'use client';

import surface from '@/ui/ice-v4/data-surface.module.css';

import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { changeMyPasswordAction } from '@/features/access/server/actions';
import { clearDetailCache } from '@/features/catalog/shell/catalog-detail-cache';
import shellStyles from './shell.module.css';
import { createClient } from '@/lib/auth-client';

export function WorkspaceAccountMenu({ label, onLogout }: { label: string; onLogout: () => void }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 3500);
    return () => window.clearTimeout(timer);
  }, [notice]);
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger data-testid="ice-v4-account" className={shellStyles.accountMenuTrigger} render={<Button variant="ghost" size="sm" />}><span>{label}</span><ChevronDown className="ice-chevron" aria-hidden /></DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => { setError(''); setNotice(''); setOpen(true); }}>修改密码</DropdownMenuItem>
        <DropdownMenuItem disabled={pending} onClick={() => start(async () => {
          clearDetailCache();
          const result = await createClient().auth.signOut();
          if (result.error) return setNotice('退出登录失败，请重试。');
          onLogout(); router.push('/auth/login'); router.refresh();
        })}>退出登录</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    {notice && <span role="status" className={shellStyles.accountNotice}>{notice}</span>}
    <Dialog open={open} onOpenChange={(value) => { if (!pending) setOpen(value); }}>
      <DialogContent><DialogTitle>修改密码</DialogTitle>
        {open && <form className="grid gap-3" onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          start(async () => {
            const result = await changeMyPasswordAction({ currentPassword: String(form.get('currentPassword')), newPassword: String(form.get('newPassword')) });
            if (!result.success) return setError(result.error);
            setOpen(false); setNotice('密码已修改');
          });
        }}>
          <label className="grid gap-1"><span className="required-label">原密码</span><Input name="currentPassword" type="password" autoComplete="current-password" required maxLength={128} /></label>
          <label className="grid gap-1"><span className="required-label">新密码</span><Input name="newPassword" type="password" autoComplete="new-password" required minLength={8} maxLength={128} /></label>
          {error && <p className={surface.failure} role="alert">{error}</p>}
          <Button type="submit" disabled={pending}>保存密码</Button>
        </form>}
      </DialogContent>
    </Dialog>
  </>;
}
