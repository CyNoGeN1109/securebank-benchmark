import { Alert } from '../../components/Alert';
import { Button } from '../../components/Button';

export function ReasonGate({ onRetry }: { onRetry: () => void }) {
  return (
    <Alert tone="warning" title="Access reason required">
      Provide a business justification to view this data.{' '}
      <Button size="sm" variant="secondary" onClick={onRetry}>
        Provide reason
      </Button>
    </Alert>
  );
}
