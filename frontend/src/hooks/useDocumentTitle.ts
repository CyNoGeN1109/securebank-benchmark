import { useEffect } from 'react';

export function useDocumentTitle(title: string) {
  useEffect(() => {
    const prev = document.title;
    document.title = title ? `${title} \u00b7 SecureBank` : 'SecureBank';
    return () => {
      document.title = prev;
    };
  }, [title]);
}
