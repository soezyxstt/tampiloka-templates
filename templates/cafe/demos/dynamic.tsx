import React, { Suspense, lazy, type ComponentType } from 'react';

type DynamicOptions = {
  loading?: () => React.ReactNode;
  ssr?: boolean;
};

/** Vite shim for next/dynamic used by the Pages showcase bundle. */
export default function dynamic<P extends Record<string, unknown>>(
  loader: () => Promise<{ default: ComponentType<P> } | ComponentType<P>>,
  options?: DynamicOptions,
): ComponentType<P> {
  const LazyComponent = lazy(async () => {
    const loaded = await loader();
    return 'default' in loaded ? loaded : { default: loaded };
  });
  return function DynamicComponent(props: P) {
    const fallback = options?.loading ? options.loading() : null;
    return (
      <Suspense fallback={fallback}>
        <LazyComponent {...props} />
      </Suspense>
    );
  };
}
