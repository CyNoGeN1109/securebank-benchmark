import { accountsApi } from '../api/accounts';
import type { Account } from '../api/types';
import { useAsync } from './useAsync';

export function useAccounts() {
  const state = useAsync((signal) => accountsApi.list(signal).then((r) => r.items), []);
  const accounts: Account[] = state.data ?? [];
  const active = accounts.filter((a) => a.status === 'active');
  const byId = (id: string | null | undefined) => accounts.find((a) => a.id === id);
  return { ...state, accounts, active, byId };
}
