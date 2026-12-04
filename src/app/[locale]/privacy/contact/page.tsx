import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import notices from './notice.json';

type PageProps = { params: Promise<{ locale: string }> };

function contactNotice(locale: string) {
  if (locale !== 'en' && locale !== 'it') notFound();
  return notices[locale];
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  return { title: contactNotice(locale).title };
}

export default async function ContactPrivacyNotice({ params }: PageProps) {
  const { locale } = await params;
  const notice = contactNotice(locale);

  return (
    <article className='mx-auto w-full max-w-3xl px-4 py-12 sm:px-6'>
      <h1 className='text-2xl font-semibold sm:text-3xl'>{notice.title}</h1>
      <p className='mt-2 text-sm text-fg/70'>contact-v1</p>
      {notice.sections.map(({ heading, text }) => (
        <section key={heading} className='mt-6'>
          <h2 className='font-semibold'>{heading}</h2>
          <p className='mt-2 leading-relaxed text-fg/80'>{text}</p>
        </section>
      ))}
    </article>
  );
}
