import { checkPassword } from '../lib/validation';

const LABELS = ['Too weak', 'Weak', 'Fair', 'Good', 'Strong'];

export function PasswordStrength({ password, email, fullName }: { password: string; email?: string; fullName?: string }) {
  if (!password) return null;
  const r = checkPassword(password, { email, fullName });
  return (
    <div className="pw-strength" aria-live="polite">
      <div className={`pw-meter pw-${r.score}`}>
        {[0, 1, 2, 3].map((i) => (
          <span key={i} className={i < r.score ? 'on' : undefined} />
        ))}
      </div>
      <span className="pw-label">{LABELS[r.score]}</span>
      {r.problems.length > 0 && (
        <ul className="pw-problems">
          {r.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
