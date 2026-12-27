import { CSPProvider } from '@base-ui/react/csp-provider';
import { RouterProvider } from '@tanstack/react-router';
import { Button, ErrorState, ToastProvider, TooltipProvider } from './ds';
import { t } from './i18n';
import { router } from './router';
import { ErrorBoundary } from './shell/ErrorBoundary';

export function App() {
  return (
    <ErrorBoundary
      fallback={(error) => (
        <div className="flex h-full items-center justify-center bg-canvas p-6">
          <ErrorState
            title={t('errors.boundaryTitle')}
            description={t('errors.boundaryBody')}
            detail={error.message}
            actions={<Button onClick={() => window.location.reload()}>{t('errors.reload')}</Button>}
          />
        </div>
      )}
    >
      {/*
        The server's CSP allows no inline <style> elements. Base UI would inject one for its
        popups; the rules it carries live in styles/index.css instead.
      */}
      <CSPProvider disableStyleElements>
        <TooltipProvider delay={400}>
          <ToastProvider closeLabel={t('common.close')}>
            <RouterProvider router={router} />
          </ToastProvider>
        </TooltipProvider>
      </CSPProvider>
    </ErrorBoundary>
  );
}
