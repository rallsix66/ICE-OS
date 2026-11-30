'use client';

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { LogIn, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { lockPageScroll } from '@/ui/ice-v4/scroll-lock';
import dialogStyles from '@/ui/ice-v4/ice-v4.module.css';
import { BIGSELLER_LOGIN_HEIGHT, BIGSELLER_LOGIN_WIDTH, type BigSellerLoginCommand, type BigSellerLoginReply } from '../bigseller-login-contract';
import { startBigSellerLoginAction } from '../server/bigseller-login-actions';
import styles from './bigseller-login.module.css';
import buttons from './sync-view.module.css';

const FRAME_INTERVAL_MS = 350;
const REMOTE_KEYS = new Set(['Tab', 'Backspace', 'Delete', 'Enter', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);
const REPLY_STATES = ['waiting', 'success', 'mismatch', 'busy', 'expired', 'error', 'closed'] as const;

type LoginInput = Extract<BigSellerLoginCommand, { type: 'input' }>['event'];
type LoginDisplay = {
  phase: BigSellerLoginReply['state'] | 'starting' | 'checking';
  image?: string;
  message?: string;
};

interface LoginAttempt {
  sessionId: string | null;
  pending: BigSellerLoginCommand[];
  inFlight: boolean;
  checking: boolean;
  autoCheckStarted: boolean;
  closing: boolean;
}

const phaseText: Record<LoginDisplay['phase'], string> = {
  starting: '正在连接服务器上的登录窗口…',
  waiting: '请在下方登录 BigSeller 并完成验证，ICEOS 会自动核验。',
  checking: '正在核对账号并保存登录会话…',
  success: '已核对绑定账号，BigSeller 登录已恢复。',
  mismatch: '登录账号与系统绑定的 BigSeller 账号不一致。请重新打开窗口并登录绑定账号。',
  busy: 'BigSeller 浏览器正在使用中。请稍后重试。',
  expired: '登录窗口已超时，请重新打开。',
  error: '无法连接 BigSeller 登录窗口，请重试。',
  closed: '登录窗口已关闭。',
};

async function sendLoginCommand(sessionId: string, command: BigSellerLoginCommand): Promise<BigSellerLoginReply> {
  const response = await fetch('/api/inventory/bigseller-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
    body: JSON.stringify({ sessionId, command }),
  });
  if (!response.ok) throw new Error('BigSeller login request failed');
  const reply: unknown = await response.json();
  if (!reply || typeof reply !== 'object' || !('state' in reply)) throw new Error('Invalid BigSeller login reply');
  const state = REPLY_STATES.find((candidate) => candidate === reply.state);
  if (!state) throw new Error('Invalid BigSeller login reply');
  return {
    state,
    image: 'image' in reply && typeof reply.image === 'string' ? reply.image : undefined,
    message: 'message' in reply && typeof reply.message === 'string' ? reply.message : undefined,
    ready: 'ready' in reply && reply.ready === true,
  };
}

export function BigSellerLogin() {
  const router = useRouter();
  const [view, setView] = useState<LoginDisplay | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const finishRef = useRef<HTMLButtonElement>(null);
  const attemptRef = useRef<LoginAttempt | null>(null);
  const pointerRef = useRef<number | null>(null);
  const open = view !== null;

  const drain = useCallback(async (attempt: LoginAttempt) => {
    const sessionId = attempt.sessionId;
    if (!sessionId || attempt.inFlight) return;
    attempt.inFlight = true;
    try {
      let command = attempt.pending.shift();
      while (command) {
        const reply = await sendLoginCommand(sessionId, command);
        if (command.type === 'close') break;
        if (!attempt.closing) {
          if (reply.state !== 'waiting') {
            attempt.pending.length = 0;
            attemptRef.current = null;
            if (reply.state === 'success') {
              pointerRef.current = null;
              setView(null);
              toast.success(reply.message ?? phaseText.success);
              router.refresh();
            } else {
              setView({ phase: reply.state, message: reply.message });
            }
            break;
          }
          if (command.type === 'finish') attempt.checking = false;
          if (command.type === 'frame' && reply.ready && !attempt.checking && !attempt.autoCheckStarted) {
            attempt.autoCheckStarted = true;
            attempt.checking = true;
            attempt.pending.push({ type: 'finish' });
            setView({ phase: 'checking' });
          } else if (reply.image || reply.message || command.type === 'finish') {
            const fromFrame = command.type === 'frame';
            setView((previous) => ({
              phase: attempt.checking ? 'checking' : 'waiting',
              image: fromFrame && reply.message ? reply.image : (reply.image ?? previous?.image),
              message: reply.message ?? (fromFrame && reply.image ? undefined : previous?.message),
            }));
          }
        }
        command = attempt.pending.shift();
      }
    } catch {
      if (!attempt.closing) setView({ phase: 'error' });
      attempt.pending.length = 0;
      attempt.closing = true;
      void sendLoginCommand(sessionId, { type: 'close' }).catch(() => {});
    } finally {
      attempt.inFlight = false;
      if (attempt.closing && attemptRef.current === attempt) attemptRef.current = null;
    }
  }, [router]);

  const end = useCallback(() => {
    const attempt = attemptRef.current;
    if (!attempt || attempt.closing) return;
    attempt.closing = true;
    attempt.pending = [{ type: 'close' }];
    void drain(attempt);
  }, [drain]);

  const queue = useCallback((command: BigSellerLoginCommand) => {
    const attempt = attemptRef.current;
    if (!attempt?.sessionId || attempt.closing || attempt.checking) return;
    const pending = attempt.pending;
    const previous = pending.at(-1);
    if (command.type === 'frame' && pending.some((entry) => entry.type === 'frame')) return;
    if (command.type === 'input' && previous?.type === 'input') {
      const next = command.event;
      const last = previous.event;
      if (next.kind === 'pointer' && next.action === 'move' && last.kind === 'pointer' && last.action === 'move') {
        pending[pending.length - 1] = command;
        return;
      }
      if (next.kind === 'text' && last.kind === 'text' && last.text.length + next.text.length <= 256) {
        last.text += next.text;
        return;
      }
    }
    pending.push(command);
    if (command.type === 'finish') {
      attempt.checking = true;
      setView((previous) => ({ phase: 'checking', image: previous?.image }));
    }
    void drain(attempt);
  }, [drain]);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    dialog?.showModal();
    const unlock = lockPageScroll();
    return () => {
      dialog?.close();
      unlock();
    };
  }, [open]);

  useEffect(() => {
    if (view?.phase !== 'waiting') return;
    const interval = window.setInterval(() => queue({ type: 'frame' }), FRAME_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [view?.phase, queue]);

  useEffect(() => end, [end]);

  async function start() {
    if (attemptRef.current) return;
    const attempt: LoginAttempt = {
      sessionId: null, pending: [], inFlight: false, checking: false, autoCheckStarted: false, closing: false,
    };
    attemptRef.current = attempt;
    pointerRef.current = null;
    setView({ phase: 'starting' });
    try {
      const result = await startBigSellerLoginAction();
      if (!result.ok) {
        attemptRef.current = null;
        if (!attempt.closing) setView({ phase: 'error', message: result.message });
        return;
      }
      attempt.sessionId = result.sessionId;
      if (attempt.closing) {
        await drain(attempt);
        return;
      }
      setView({ phase: 'waiting' });
      queue({ type: 'frame' });
    } catch {
      attemptRef.current = null;
      if (!attempt.closing) setView({ phase: 'error' });
    }
  }

  function close() {
    if (attemptRef.current?.checking) return;
    pointerRef.current = null;
    setView(null);
    end();
  }

  function input(event: LoginInput) {
    if (view?.phase === 'waiting' && view.image) queue({ type: 'input', event });
  }

  function pointer(event: PointerEvent<HTMLDivElement>, action: 'down' | 'move' | 'up') {
    if (view?.phase !== 'waiting' || !view.image) return;
    if (action === 'down') {
      if (pointerRef.current !== null || event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      pointerRef.current = event.pointerId;
    } else if (pointerRef.current !== event.pointerId) {
      return;
    } else if (action === 'up') {
      pointerRef.current = null;
    }
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = Math.min(BIGSELLER_LOGIN_WIDTH - 1, Math.max(0, Math.floor((event.clientX - bounds.left) * BIGSELLER_LOGIN_WIDTH / bounds.width)));
    const y = Math.min(BIGSELLER_LOGIN_HEIGHT - 1, Math.max(0, Math.floor((event.clientY - bounds.top) * BIGSELLER_LOGIN_HEIGHT / bounds.height)));
    input({ kind: 'pointer', action, x, y });
  }

  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.altKey) return;
    const { ctrlKey, metaKey, key, shiftKey } = event;
    if (key === 'Escape') {
      event.preventDefault();
      finishRef.current?.focus();
    } else if (ctrlKey || metaKey) {
      if (key.toLowerCase() !== 'a') return;
      event.preventDefault();
      input({ kind: 'key', key: 'Control+a' });
    } else if (REMOTE_KEYS.has(key)) {
      event.preventDefault();
      input({ kind: 'key', key: shiftKey && key === 'Tab' ? 'Shift+Tab' : key });
    } else if (Array.from(key).length === 1) {
      event.preventDefault();
      input({ kind: 'text', text: key });
    }
  }

  const checking = view?.phase === 'checking';
  const waiting = view?.phase === 'waiting';
  const canCheck = Boolean(view?.image || view?.message);
  const connecting = view?.phase === 'starting' || (waiting && !canCheck);
  const resultTone = view?.phase === 'success' ? 'success' : view?.phase === 'error' || view?.phase === 'mismatch' ? 'error' : undefined;

  return (
    <>
      <button type="button" className={buttons.secondaryButton} onClick={() => void start()} aria-haspopup="dialog" data-testid="bigseller-login-open">
        <LogIn size={14} aria-hidden />
        重新登录 BigSeller
      </button>
      {view ? (
        <dialog
          className={`${dialogStyles.detailDialog} ${styles.dialog}`}
          ref={dialogRef}
          aria-labelledby="bigseller-login-title"
          aria-describedby="bigseller-login-description"
          onCancel={(event) => { event.preventDefault(); close(); }}
          data-testid="bigseller-login-dialog"
        >
          <header className={dialogStyles.detailHeader}>
            <div>
              <h2 id="bigseller-login-title" data-slot="dialog-title">重新登录 BigSeller</h2>
              <p id="bigseller-login-description" data-slot="dialog-description">恢复库存同步使用的登录会话</p>
            </div>
            <button type="button" className={dialogStyles.iconButton} onClick={close} disabled={checking} aria-label="关闭登录窗口">
              <X size={18} strokeWidth={1.8} aria-hidden />
            </button>
          </header>
          <div className={`${dialogStyles.detailBody} ${styles.body}`}>
            <p id="bigseller-login-status" className={styles.status} data-tone={resultTone} role="status" data-testid="bigseller-login-status">
              {view.message ?? (connecting ? phaseText.starting : phaseText[view.phase])}
            </p>
            {view.image ? (
              <div
                className={styles.viewport}
                aria-label="BigSeller 登录操作区"
                aria-describedby="bigseller-login-status bigseller-login-keyboard"
                aria-disabled={checking || undefined}
                role="group"
                tabIndex={checking ? -1 : 0}
                onPointerDown={(event) => pointer(event, 'down')}
                onPointerMove={(event) => pointer(event, 'move')}
                onPointerUp={(event) => pointer(event, 'up')}
                onPointerCancel={(event) => pointer(event, 'up')}
                onLostPointerCapture={(event) => pointer(event, 'up')}
                onKeyDown={keyboard}
                onPaste={(event) => {
                  const text = event.clipboardData.getData('text');
                  if (text && text.length <= 256) {
                    event.preventDefault();
                    input({ kind: 'text', text });
                  }
                }}
                onWheel={(event) => input({ kind: 'scroll', deltaY: Math.min(1000, Math.max(-1000, Math.round(event.deltaY))) })}
                data-testid="bigseller-login-viewport"
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- 实时窗口帧直接显示，无需二次加载。 */}
                <img src={`data:image/jpeg;base64,${view.image}`} alt="BigSeller 页面" draggable={false} />
              </div>
            ) : null}
            {waiting && view.image ? <p id="bigseller-login-keyboard" className={styles.keyboardHint}>使用键盘时，按 Esc 回到「检查登录」。</p> : null}
          </div>
          <footer className={styles.actions}>
            <button type="button" className={buttons.secondaryButton} disabled={checking} onClick={close}>
              {waiting || connecting ? '取消' : '关闭'}
            </button>
            {waiting || checking ? (
              <button ref={finishRef} type="button" className={buttons.primaryButton} disabled={!canCheck || checking} onClick={() => queue({ type: 'finish' })}>
                {checking ? '正在检查…' : '检查登录'}
              </button>
            ) : null}
          </footer>
        </dialog>
      ) : null}
    </>
  );
}
