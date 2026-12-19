import { useIdleTimeout } from '../hooks/useIdleTimeout';
import { useSession } from './SessionProvider';
import { Modal } from './Modal';
import { Button } from './Button';

export function IdleWarning() {
  const { status, logout, refresh } = useSession();
  const { warning, remaining, extend } = useIdleTimeout(status === 'authenticated', () => void logout('idle'));
  // Touch the server session too, so its own idle timer is reset.
  const stay = () => {
    extend();
    void refresh();
  };
  const mm = Math.floor(remaining / 60);
  const ss = String(remaining % 60).padStart(2, '0');
  return (
    <Modal open={warning} title="Are you still there?" size="sm" dismissible={false} onClose={stay}>
      <p>
        For your security you will be signed out in{' '}
        <strong>
          {mm}:{ss}
        </strong>{' '}
        due to inactivity.
      </p>
      <div className="form-actions">
        <Button variant="secondary" onClick={() => void logout('user')}>
          Sign out now
        </Button>
        <Button onClick={stay} data-autofocus>
          Stay signed in
        </Button>
      </div>
    </Modal>
  );
}
