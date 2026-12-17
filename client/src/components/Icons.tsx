import type { SVGProps } from 'react';

const base = (props: SVGProps<SVGSVGElement>) => ({
  width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true,
  ...props,
});

export const ChatIcon = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M4 5.5h16v11H9l-4.5 3.2v-3.2H4z"/><path d="M8 10h8M8 13h5"/></svg>;
export const ContactsIcon = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><circle cx="12" cy="8" r="3.2"/><path d="M5.5 20c.4-4 2.7-6 6.5-6s6.1 2 6.5 6"/></svg>;
export const GroupsIcon = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><circle cx="9" cy="8.5" r="2.8"/><circle cx="17" cy="9.5" r="2.1"/><path d="M3.8 19c.4-3.4 2.1-5.2 5.2-5.2s4.8 1.8 5.2 5.2M15 13.6c3.3-.4 5 1.1 5.3 4.4"/></svg>;
export const SendIcon = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M3.5 11.4 20.5 4l-6.3 16.2-3.1-6.7z"/><path d="m11.1 13.5 4-4"/></svg>;
export const PlusIcon = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M12 5v14M5 12h14"/></svg>;
export const SearchIcon = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><circle cx="10.5" cy="10.5" r="6.2"/><path d="m15.2 15.2 4.3 4.3"/></svg>;
export const LogoutIcon = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M10 5H5v14h5M14 8l4 4-4 4M8 12h10"/></svg>;
export const CloseIcon = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="m6 6 12 12M18 6 6 18"/></svg>;
