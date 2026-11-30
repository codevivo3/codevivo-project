import type { SVGProps } from 'react';

export type BrandSpinnerSize = 'sm' | 'md' | 'lg' | 'xl';

export type BrandSpinnerProps = {
  className?: string;
  size?: BrandSpinnerSize;
};

const sizeClassNames: Record<BrandSpinnerSize, string> = {
  sm: 'h-5 w-5',
  md: 'h-8 w-8',
  lg: 'h-12 w-12',
  xl: 'h-16 w-16',
};

function joinClassNames(...classNames: Array<string | undefined>) {
  return classNames.filter(Boolean).join(' ');
}

export default function BrandSpinner({
  className,
  size = 'md',
}: BrandSpinnerProps) {
  const svgProps: SVGProps<SVGSVGElement> = {
    'aria-hidden': true,
    className: joinClassNames(
      'shrink-0 animate-spin [animation-duration:1.8s] motion-reduce:animate-none',
      sizeClassNames[size],
      className,
    ),
    fill: 'none',
    focusable: 'false',
    viewBox: '0 0 48 48',
  };

  return (
    <svg {...svgProps}>
      <circle
        cx='24'
        cy='24'
        r='19'
        pathLength='100'
        stroke='currentColor'
        strokeWidth='4'
        className='text-fg/15'
      />
      <circle
        cx='24'
        cy='24'
        r='19'
        pathLength='100'
        stroke='var(--brand-blue)'
        strokeDasharray='27 73'
        strokeLinecap='round'
        strokeWidth='4'
        transform='rotate(-90 24 24)'
      />
      <circle
        cx='24'
        cy='24'
        r='19'
        pathLength='100'
        stroke='var(--brand-gold)'
        strokeDasharray='27 73'
        strokeDashoffset='-50'
        strokeLinecap='round'
        strokeWidth='4'
        transform='rotate(-90 24 24)'
      />
    </svg>
  );
}
