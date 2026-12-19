import { Link } from 'react-router-dom';
import { paths } from '../lib/routes';
import { useDocumentTitle } from '../hooks/useDocumentTitle';

export function NotFoundPage() {
  useDocumentTitle('Page not found');
  return (
    <div className="empty-state">
      <h1>Page not found</h1>
      <p>The page you requested doesn't exist or has moved.</p>
      <Link to={paths.dashboard} className="btn btn-primary">
        Go to dashboard
      </Link>
    </div>
  );
}
