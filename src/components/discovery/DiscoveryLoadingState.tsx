'use client';

import { useTranslations } from 'next-intl';
import BrandSpinner from '@/components/ui/BrandSpinner';

export default function DiscoveryLoadingState() {
  const t = useTranslations('discovery.loading');

  return (
    <main className='discovery-lifecycle-view flex min-h-[70vh] flex-1 items-center justify-center px-4 py-16 sm:px-6 sm:py-24'>
      <section
        className='mx-auto w-full max-w-2xl text-center'
        aria-labelledby='discovery-loading-title'
        aria-live='polite'
        aria-busy='true'
      >
        <div className='flex justify-center'>
          <BrandSpinner size='lg' className='sm:h-16 sm:w-16' />
        </div>
        <p className='mt-7 font-mono-var text-xs uppercase tracking-[0.2em] text-primary'>
          Project Discovery
        </p>
        <h1
          id='discovery-loading-title'
          className='mt-3 text-3xl font-semibold sm:text-4xl'
        >
          {t('title')}
        </h1>
        <p className='mx-auto mt-4 max-w-xl text-sm leading-relaxed text-fg/70 sm:text-base'>
          {t('description')}
        </p>
      </section>
    </main>
  );
}
