"""Run one manually operated BigSeller sign-in session over private stdio."""
from __future__ import annotations

import base64
import json
import os
import queue
import re
import sys
import threading
import time
import traceback
from contextlib import closing
from urllib.parse import urlsplit

import bigseller_session as session


# ICEOS sends positions on a 1120 by 720 grid. Use a wider browser viewport
# with the same aspect ratio so BigSeller's login form and captcha fit.
INPUT_WIDTH, INPUT_HEIGHT = 1120, 720
VIEWPORT = {'width': 1400, 'height': 900}
LIFETIME_SECONDS = 600
BIGSELLER_COOKIE_DOMAIN = re.compile(r'^\.?(?:[a-z0-9-]+\.)*bigseller\.(?:pro|com)$', re.IGNORECASE)
INVENTORY_TABLE = 'table.vxe-table--body'
SIGN_IN_REQUIRED = 'BigSeller 仍显示登录页。请在下方完成登录和验证，再点「检查登录」。'
INVENTORY_NOT_READY = '尚未读到 BigSeller 库存页面，登录会话尚未保存。请稍后再点「检查登录」。'


class LoginExpired(Exception):
    pass


def within(deadline: float, max_ms: int) -> int:
    remaining = int((deadline - time.monotonic()) * 1000)
    if remaining <= 0:
        raise LoginExpired
    return min(remaining, max_ms)


def is_bigseller_url(url: str) -> bool:
    parts = urlsplit(url)
    return (parts.scheme == 'https' and parts.port in (None, 443) and parts.username is None
            and bool(BIGSELLER_COOKIE_DOMAIN.fullmatch(parts.hostname or '')))


def guard_navigation(route) -> None:
    request = route.request
    if request.is_navigation_request() and not is_bigseller_url(request.url):
        # The operator controls the BigSeller page only. Leave embedded
        # verification frames and their resources available.
        from playwright.sync_api import Error
        try:
            is_main_frame = request.frame.parent_frame is None
        except Error:
            is_main_frame = True
        if is_main_frame:
            route.abort()
            return
    route.continue_()


def verified_account(page, deadline: float) -> tuple[str | None, str | None]:
    from playwright.sync_api import TimeoutError
    try:
        page.goto(session.INVENTORY_URL, wait_until='commit', timeout=within(deadline, 8_000))
        page.locator(f'{INVENTORY_TABLE}, input[type=password]:visible').first.wait_for(
            state='attached', timeout=within(deadline, 14_000),
        )
    except TimeoutError:
        return None, INVENTORY_NOT_READY
    if not is_bigseller_url(page.url):
        return None, INVENTORY_NOT_READY
    if session.is_login_page(page):
        return None, '核验库存时，BigSeller 跳回了登录页，会话尚未保存。请重新打开登录窗口后再试。'
    label_deadline = min(deadline, time.monotonic() + 3)
    while True:
        label = (session.detect_account_label(page) or '').strip()
        if label:
            return label, None
        remaining_ms = int((label_deadline - time.monotonic()) * 1000)
        if remaining_ms <= 0:
            return None, '已打开 BigSeller 库存页，但暂未读取到账号，登录会话尚未保存。请稍后再检查。'
        page.wait_for_timeout(min(250, remaining_ms))


def bigseller_cookies(context):
    return [cookie for cookie in context.cookies()
            if BIGSELLER_COOKIE_DOMAIN.fullmatch(cookie['domain'])]


def install_session(playwright, source_context, expected_label: str, deadline: float) -> bool:
    from playwright.sync_api import TimeoutError

    new_cookies = bigseller_cookies(source_context)
    if not new_cookies:
        return False
    if within(deadline, 35_000) < 35_000:
        raise LoginExpired

    def open_target(timeout_ms: int):
        return session.launch_context(playwright, headless=True, accept_downloads=False, timeout_ms=timeout_ms)

    def replace_cookies(target, cookies) -> None:
        target.clear_cookies(domain=BIGSELLER_COOKIE_DOMAIN)
        target.add_cookies(cookies)

    rollback_cookies = None
    try:
        with closing(open_target(within(deadline, 5_000))) as target:
            rollback_cookies = bigseller_cookies(target)
            replace_cookies(target, new_cookies)

        # The sync worker starts Chrome afresh, so verify the saved profile that way.
        with closing(open_target(within(deadline, 5_000))) as target:
            page = target.pages[0] if target.pages else target.new_page()
            label, _ = verified_account(page, deadline)
            if label == expected_label:
                session.persist_cookies(target)
            else:
                replace_cookies(target, rollback_cookies)
        rollback_cookies = None
        return label == expected_label
    except TimeoutError:
        return False
    finally:
        if rollback_cookies is not None:
            with closing(open_target(5_000)) as target:
                replace_cookies(target, rollback_cookies)


def send_input(page, event: dict) -> None:
    if event['kind'] == 'pointer':
        page.mouse.move(
            event['x'] * VIEWPORT['width'] / INPUT_WIDTH,
            event['y'] * VIEWPORT['height'] / INPUT_HEIGHT,
        )
        if event['action'] == 'down':
            page.mouse.down()
        elif event['action'] == 'up':
            page.mouse.up()
    elif event['kind'] == 'key':
        page.keyboard.press(event['key'])
    elif event['kind'] == 'text':
        page.keyboard.insert_text(event['text'])
    elif event['kind'] == 'scroll':
        page.mouse.wheel(0, event['deltaY'])


def handle_request(playwright, context, page, request: dict, expected_label: str, deadline: float) -> dict:
    command = request['type']
    if command == 'close':
        return {'state': 'closed'}
    within(deadline, 1)
    if not is_bigseller_url(page.url):
        return {'state': 'error', 'message': 'BigSeller 登录窗口已离开登录站点。'}
    if command == 'finish':
        if session.is_login_page(page):
            return {'state': 'waiting', 'message': SIGN_IN_REQUIRED}
        # Keep the operator's page intact while checking the shared login session.
        with closing(context.new_page()) as probe:
            label, problem = verified_account(probe, deadline)
        if label is None:
            return {'state': 'waiting', 'message': problem}
        if label != expected_label:
            return {'state': 'mismatch', 'message': '登录账号与当前绑定的 BigSeller 账号不一致。'}
        session.persist_cookies(context)
        if not install_session(playwright, context, expected_label, deadline):
            return {'state': 'waiting', 'message': '已核对 BigSeller 账号，但暂未能验证同步浏览器中的会话。请稍后再检查。'}
        return {'state': 'success', 'message': '已验证并保存 BigSeller 登录会话。'}
    if not session.is_login_page(page):
        if command == 'frame' and urlsplit(page.url).path.startswith('/web/') and session.detect_account_label(page):
            return {'state': 'waiting', 'ready': True, 'message': '已进入 BigSeller，可以核验登录会话。'}
        return {'state': 'waiting', 'message': '完成 BigSeller 登录后，请点「检查登录」。'}
    if command == 'input':
        send_input(page, request['event'])
        return {'state': 'waiting'}
    if command == 'frame':
        from playwright.sync_api import TimeoutError
        try:
            image = page.screenshot(type='jpeg', quality=65, scale='css', timeout=within(deadline, 3_000))
        except TimeoutError:
            return {'state': 'waiting'}
        if len(image) > 740_000:
            return {'state': 'waiting', 'message': '登录画面暂未传回，请稍候。'}
        return {'state': 'waiting', 'image': base64.b64encode(image).decode('ascii')}
    return {'state': 'error', 'message': '登录窗口收到无法处理的命令。'}


def read_requests(incoming: queue.Queue) -> None:
    # Use raw input so Python can exit on expiry while the reader awaits input.
    pending = b''
    try:
        while chunk := os.read(sys.stdin.fileno(), 4096):
            for part in (pending + chunk).splitlines(keepends=True):
                if part.endswith(b'\n'):
                    incoming.put(json.loads(part))
                    pending = b''
                else:
                    pending = part
            if len(pending) > 65_536:
                return
    except (OSError, ValueError):
        return
    finally:
        incoming.put(None)


def respond(request_id: int, outcome: dict) -> None:
    print(json.dumps({'id': request_id, **outcome}), flush=True)


def run(expected_label: str, incoming: queue.Queue, deadline: float) -> None:
    from playwright.sync_api import sync_playwright

    if not expected_label:
        respond(0, {'state': 'error', 'message': '请先绑定库存同步的 BigSeller 账号。'})
        return
    chrome = session.chrome_path()
    if chrome is None:
        respond(0, {'state': 'error', 'message': '库存同步主机尚未配置 Google Chrome。'})
        return
    try:
        token = session.acquire_browser_lock('web-login', wait_seconds=0)
    except RuntimeError as error:
        if not str(error).startswith('BROWSER_LOCKED:'):
            raise
        respond(0, {'state': 'busy', 'message': 'BigSeller 浏览器正在使用，请稍后重试。'})
        return
    request_id = 0
    phase = 'open'
    try:
        with sync_playwright() as playwright:
            with closing(playwright.chromium.launch(
                executable_path=chrome, headless=True, timeout=within(deadline, 13_000),
            )) as browser, closing(browser.new_context(
                viewport=VIEWPORT, device_scale_factor=1, accept_downloads=False, service_workers='block',
            )) as context:
                context.route('**/*', guard_navigation)
                page = context.new_page()
                page.on('popup', lambda popup: popup.close())
                page.goto(session.INVENTORY_URL, wait_until='commit', timeout=within(deadline, 12_000))
                check_message = None
                while True:
                    request = incoming.get(timeout=within(deadline, LIFETIME_SECONDS * 1000) / 1000)
                    if request is None:
                        return
                    request_id = request['id']
                    phase = request['type']
                    outcome = handle_request(playwright, context, page, request, expected_label, deadline)
                    if outcome['state'] != 'waiting':
                        break
                    if request['type'] == 'finish':
                        check_message = outcome['message']
                    elif request['type'] == 'input':
                        check_message = None
                    elif check_message:
                        outcome['message'] = check_message
                        outcome.pop('ready', None)
                    respond(request_id, outcome)
                    request_id = 0
    except (LoginExpired, queue.Empty):
        outcome = {'state': 'expired', 'message': '本次 BigSeller 登录已超时，请重新打开窗口。'}
    except BrokenPipeError:
        return
    except Exception as error:
        frames = traceback.extract_tb(error.__traceback__)
        location = ' > '.join(f'{frame.name}:{frame.lineno}' for frame in frames if frame.filename == __file__)
        try:
            with (session.SESSION_DIR / 'web-login-errors.log').open('a', encoding='utf-8') as log:
                log.write(f'{session.now_iso()} {phase} {type(error).__name__} {location}\n')
        except OSError:
            pass
        outcome = {'state': 'error', 'message': '无法使用 BigSeller 登录窗口，请重试。'}
    finally:
        session.release_browser_lock(token)
    respond(request_id, outcome)


def main() -> None:
    deadline = time.monotonic() + LIFETIME_SECONDS
    incoming: queue.Queue = queue.Queue(maxsize=4)
    threading.Thread(target=read_requests, args=(incoming,), daemon=True).start()
    try:
        run(os.environ.get('ICEOS_BIGSELLER_LOGIN_LABEL', '').strip(), incoming, deadline)
    except BrokenPipeError:
        pass
    except Exception:
        respond(0, {'state': 'error', 'message': '无法启动 BigSeller 登录浏览器，请检查服务器配置。'})


if __name__ == '__main__':
    main()
