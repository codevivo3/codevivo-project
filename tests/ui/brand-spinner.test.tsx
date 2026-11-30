import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import BrandSpinner from '../../src/components/ui/BrandSpinner';

test('brand spinner renders opposing blue and gold arcs on a neutral track', () => {
  const markup = renderToStaticMarkup(<BrandSpinner size='lg' className='mx-auto' />);

  assert.match(markup, /aria-hidden="true"/u);
  assert.match(markup, /focusable="false"/u);
  assert.match(markup, /h-12 w-12/u);
  assert.match(markup, /mx-auto/u);
  assert.match(markup, /motion-reduce:animate-none/u);
  assert.match(markup, /stroke="var\(--brand-blue\)"/u);
  assert.match(markup, /stroke="var\(--brand-gold\)"/u);
  assert.match(markup, /stroke-linecap="round"/u);
  assert.match(markup, /stroke-dashoffset="-50"/u);
  assert.equal((markup.match(/<circle/gu) ?? []).length, 3);
});

test('brand spinner supports every documented size variant', () => {
  const expectedClasses = {
    sm: 'h-5 w-5',
    md: 'h-8 w-8',
    lg: 'h-12 w-12',
    xl: 'h-16 w-16',
  } as const;

  for (const [size, className] of Object.entries(expectedClasses)) {
    const markup = renderToStaticMarkup(
      <BrandSpinner size={size as keyof typeof expectedClasses} />,
    );
    assert.match(markup, new RegExp(className.replace(' ', '.*'), 'u'));
  }
});
