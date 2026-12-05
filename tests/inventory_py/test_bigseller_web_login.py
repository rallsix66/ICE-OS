from __future__ import annotations

import json
import queue
import time
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

import bigseller_web_login as login


EXPECTED = 'worker@example.test'
OLD_COOKIE = {'domain': '.bigseller.pro', 'name': 'session', 'value': 'previous'}
NEW_COOKIE = {'domain': '.bigseller.pro', 'name': 'session', 'value': 'renewed'}
OTHER_COOKIE = {'domain': 'example.test', 'name': 'session', 'value': 'unrelated'}


def deadline() -> float:
    return time.monotonic() + 60


@pytest.mark.parametrize('url,allowed', [
    ('https://www.bigseller.pro/web/inventory/', True),
    ('https://help.bigseller.com/zh_CN/login.htm', True),
    ('http://www.bigseller.pro/login', False),
    ('https://www.bigseller.pro:8000/login', False),
    ('https://www.bigseller.pro.evil.test/login', False),
    ('https://www.bigseller.pro@evil.test/login', False),
])
def test_bigseller_navigation_uses_https_and_official_domains(url, allowed):
    assert login.is_bigseller_url(url) == allowed


@pytest.mark.parametrize('parent,blocked', [(None, True), ('bigseller-frame', False)])
def test_top_level_external_navigation_blocked_but_embedded_verification_allowed(parent, blocked):
    route = Mock()
    route.request.url = 'https://verification.example.test/widget'
    route.request.is_navigation_request.return_value = True
    route.request.frame.parent_frame = parent
    login.guard_navigation(route)
    assert route.abort.called == blocked
    assert route.continue_.called != blocked


def test_password_entry_is_forwarded_and_does_not_appear_in_responses(monkeypatch):
    page = Mock(url='https://www.bigseller.pro/login.htm')
    page.screenshot.return_value = b'jpeg'
    monkeypatch.setattr(login.session, 'is_login_page', lambda _: True)
    assert login.handle_request(None, None, page, {
        'type': 'frame',
    }, EXPECTED, deadline()) == {'state': 'waiting', 'image': 'anBlZw=='}
    assert login.handle_request(None, None, page, {
        'type': 'input', 'event': {'kind': 'text', 'text': 'fake-password'},
    }, EXPECTED, deadline()) == {'state': 'waiting'}
    page.keyboard.insert_text.assert_called_once_with('fake-password')


def test_pointer_click_scales_to_the_wider_login_viewport():
    page = Mock()
    login.send_input(page, {'kind': 'pointer', 'action': 'down', 'x': 960, 'y': 400})

    page.mouse.move.assert_called_once_with(1200, 500)
    page.mouse.down.assert_called_once_with()


def test_stops_showing_the_browser_after_the_login_form(monkeypatch):
    page = Mock(url='https://www.bigseller.pro/web/inventory/')
    monkeypatch.setattr(login.session, 'is_login_page', lambda _: False)
    assert 'image' not in login.handle_request(None, None, page, {
        'type': 'frame',
    }, EXPECTED, deadline())
    page.screenshot.assert_not_called()
    login.handle_request(None, None, page, {
        'type': 'input', 'event': {'kind': 'key', 'key': 'Enter'},
    }, EXPECTED, deadline())
    page.keyboard.press.assert_not_called()


@pytest.mark.parametrize('url,label,ready', [
    ('https://www.bigseller.pro/web/inventory/', None, False),
    ('https://www.bigseller.pro/web/home/', EXPECTED, True),
    ('https://www.bigseller.pro/privacy/', EXPECTED, False),
])
def test_automatic_check_waits_for_an_account_on_the_application_page(monkeypatch, url, label, ready):
    page = Mock(url=url)
    monkeypatch.setattr(login.session, 'is_login_page', lambda _: False)
    monkeypatch.setattr(login.session, 'detect_account_label', lambda _: label)
    install = Mock()
    monkeypatch.setattr(login, 'install_session', install)

    result = login.handle_request(None, None, page, {'type': 'frame'}, EXPECTED, deadline())

    assert result['state'] == 'waiting'
    assert result.get('ready', False) is ready
    page.goto.assert_not_called()
    install.assert_not_called()


def test_login_in_progress_does_not_navigate_or_save(monkeypatch):
    page = Mock(url='https://www.bigseller.pro/login.htm')
    monkeypatch.setattr(login.session, 'is_login_page', lambda _: True)
    result = login.handle_request(None, None, page, {'type': 'finish'}, EXPECTED, deadline())
    assert result['state'] == 'waiting'
    assert result['message'] == login.SIGN_IN_REQUIRED
    page.goto.assert_not_called()


def test_waits_for_the_account_label_after_the_inventory_table(monkeypatch):
    page = Mock(url='https://www.bigseller.pro/web/inventory/')
    monkeypatch.setattr(login.session, 'is_login_page', lambda _: False)
    monkeypatch.setattr(login.session, 'detect_account_label', Mock(side_effect=[None, EXPECTED]))

    assert login.verified_account(page, deadline()) == (EXPECTED, None)
    page.locator.return_value.first.wait_for.assert_called_once_with(state='attached', timeout=14_000)
    page.wait_for_timeout.assert_called_once_with(250)


def test_verifying_in_a_separate_page_keeps_the_operator_session_retryable(monkeypatch):
    page = Mock(url='https://www.bigseller.pro/web/home/')
    context = Mock()
    probe = context.new_page.return_value
    verify = Mock(side_effect=[(None, login.INVENTORY_NOT_READY), (EXPECTED, None)])
    install = Mock(return_value=True)
    monkeypatch.setattr(login.session, 'is_login_page', lambda _: False)
    monkeypatch.setattr(login.session, 'persist_cookies', Mock())
    monkeypatch.setattr(login, 'verified_account', verify)
    monkeypatch.setattr(login, 'install_session', install)

    result = login.handle_request(None, context, page, {'type': 'finish'}, EXPECTED, deadline())
    assert result == {'state': 'waiting', 'message': login.INVENTORY_NOT_READY}
    install.assert_not_called()
    probe.close.assert_called_once()
    result = login.handle_request(None, context, page, {'type': 'finish'}, EXPECTED, deadline())
    assert result['state'] == 'success'
    assert all(call.args[0] is probe for call in verify.call_args_list)
    page.goto.assert_not_called()
    install.assert_called_once()


def test_frame_poll_keeps_the_last_verification_result(monkeypatch):
    from playwright import sync_api

    playwright = Mock()
    monkeypatch.setattr(sync_api, 'sync_playwright', lambda: nullcontext(playwright))
    monkeypatch.setattr(login.session, 'chrome_path', lambda: 'chrome')
    monkeypatch.setattr(login.session, 'acquire_browser_lock', lambda *_, **__: 'test-lock')
    monkeypatch.setattr(login.session, 'release_browser_lock', Mock())
    responses = Mock()
    monkeypatch.setattr(login, 'respond', responses)
    monkeypatch.setattr(login, 'handle_request', Mock(side_effect=[
        {'state': 'waiting', 'message': login.INVENTORY_NOT_READY},
        {'state': 'waiting', 'ready': True, 'message': '请点「检查登录」。'},
        {'state': 'success', 'message': '已验证并保存 BigSeller 登录会话。'},
    ]))
    commands = queue.Queue()
    for command_id, command in enumerate(['finish', 'frame', 'finish'], 1):
        commands.put({'id': command_id, 'type': command})

    login.run(EXPECTED, commands, deadline())

    assert responses.call_args_list[1].args == (2, {'state': 'waiting', 'message': login.INVENTORY_NOT_READY})
    assert responses.call_args_list[2].args[1]['state'] == 'success'


def test_frame_timeout_allows_retry_and_unexpected_failure_writes_safe_diagnostics(monkeypatch, tmp_path):
    from playwright import sync_api

    playwright = Mock()
    page = playwright.chromium.launch.return_value.new_context.return_value.new_page.return_value
    page.url = 'https://www.bigseller.pro/login.htm'
    page.screenshot.side_effect = [
        sync_api.TimeoutError('capture timed out'),
        b'jpeg',
        RuntimeError('exception details must stay private'),
    ]
    monkeypatch.setattr(sync_api, 'sync_playwright', lambda: nullcontext(playwright))
    monkeypatch.setattr(login.session, 'chrome_path', lambda: 'chrome')
    monkeypatch.setattr(login.session, 'is_login_page', lambda _: True)
    monkeypatch.setattr(login.session, 'acquire_browser_lock', lambda *_, **__: 'test-lock')
    release = Mock()
    monkeypatch.setattr(login.session, 'release_browser_lock', release)
    monkeypatch.setattr(login.session, 'SESSION_DIR', tmp_path)
    responses = Mock()
    monkeypatch.setattr(login, 'respond', responses)
    commands = queue.Queue()
    for command_id in range(1, 4):
        commands.put({'id': command_id, 'type': 'frame'})
    commands.put(None)

    login.run(EXPECTED, commands, deadline())

    assert responses.call_args_list[0].args == (1, {'state': 'waiting'})
    assert responses.call_args_list[1].args == (2, {'state': 'waiting', 'image': 'anBlZw=='})
    assert responses.call_args_list[2].args[0] == 3
    assert responses.call_args_list[2].args[1]['state'] == 'error'
    diagnostics = (tmp_path / 'web-login-errors.log').read_text(encoding='utf-8').splitlines()
    assert len(diagnostics) == 1
    assert 'frame RuntimeError run:' in diagnostics[0]
    assert 'exception details' not in diagnostics[0]
    release.assert_called_once_with('test-lock')


def test_wrong_account_never_changes_the_worker_profile(monkeypatch):
    persist = Mock()
    install = Mock()
    monkeypatch.setattr(login.session, 'is_login_page', lambda _: False)
    monkeypatch.setattr(login.session, 'persist_cookies', persist)
    monkeypatch.setattr(login, 'verified_account', lambda *_: ('other@example.test', None))
    monkeypatch.setattr(login, 'install_session', install)
    page = SimpleNamespace(url='https://www.bigseller.pro/web/inventory/')
    result = login.handle_request(None, Mock(), page, {'type': 'finish'}, EXPECTED, deadline())
    assert result['state'] == 'mismatch'
    persist.assert_not_called()
    install.assert_not_called()


@pytest.mark.parametrize('verified', [True, False])
def test_import_checks_reopened_worker_profile_and_restores_previous_cookies_on_failure(monkeypatch, verified):
    source = Mock()
    source.cookies.return_value = [NEW_COOKIE, OTHER_COOKIE]
    writer = Mock()
    writer.cookies.return_value = [OLD_COOKIE, OTHER_COOKIE]
    reopened = Mock()
    reopened.pages = ['reopened-worker-page']

    def verification(page, _deadline):
        writer.close.assert_called_once()
        reopened.close.assert_not_called()
        assert page == 'reopened-worker-page'
        return (EXPECTED, None) if verified else (None, login.INVENTORY_NOT_READY)

    launch = Mock(side_effect=[writer, reopened])
    persist = Mock()
    monkeypatch.setattr(login, 'verified_account', verification)
    monkeypatch.setattr(login.session, 'launch_context', launch)
    monkeypatch.setattr(login.session, 'persist_cookies', persist)

    assert login.install_session(None, source, EXPECTED, deadline()) is verified
    assert launch.call_count == 2
    writer.clear_cookies.assert_called_once_with(domain=login.BIGSELLER_COOKIE_DOMAIN)
    writer.add_cookies.assert_called_once_with([NEW_COOKIE])
    reopened.close.assert_called_once()
    if verified:
        persist.assert_called_once_with(reopened)
        reopened.clear_cookies.assert_not_called()
    else:
        persist.assert_not_called()
        reopened.clear_cookies.assert_called_once_with(domain=login.BIGSELLER_COOKIE_DOMAIN)
        reopened.add_cookies.assert_called_once_with([OLD_COOKIE])


def test_import_restores_previous_cookies_when_profile_reopen_times_out(monkeypatch):
    from playwright.sync_api import TimeoutError

    source = Mock()
    source.cookies.return_value = [NEW_COOKIE]
    writer = Mock()
    writer.cookies.return_value = [OLD_COOKIE]
    rollback = Mock()
    launch = Mock(side_effect=[writer, TimeoutError('reopen timed out'), rollback])
    monkeypatch.setattr(login.session, 'launch_context', launch)

    assert not login.install_session(None, source, EXPECTED, deadline())
    writer.close.assert_called_once()
    rollback.clear_cookies.assert_called_once_with(domain=login.BIGSELLER_COOKIE_DOMAIN)
    rollback.add_cookies.assert_called_once_with([OLD_COOKIE])
    rollback.close.assert_called_once()


def test_expired_session_rejects_further_input():
    with pytest.raises(login.LoginExpired):
        login.handle_request(None, None, None, {
            'type': 'input',
        }, EXPECTED, time.monotonic() - 1)


def test_reader_reassembles_only_complete_ndjson_lines(monkeypatch):
    records = [{'id': 1, 'type': 'frame'}, {'id': 2, 'type': 'close'}]
    lines = [json.dumps(record).encode() + b'\n' for record in records]
    chunks = iter([lines[0][:5], lines[0][5:] + lines[1], b''])
    monkeypatch.setattr(login.sys, 'stdin', SimpleNamespace(fileno=lambda: 0))
    monkeypatch.setattr(login.os, 'read', lambda *_: next(chunks))
    received = queue.Queue()
    login.read_requests(received)
    assert [received.get_nowait() for _ in range(3)] == [*records, None]
