import type { Metadata } from 'next';
import './admin.css';
import './admin-polish-v2.css';
export const metadata: Metadata = { title: 'WSJ Studio | Administration', robots: { index: false, follow: false } };
export default function AdminLayout({children}: {children: React.ReactNode}) { return <div className="adm-root">{children}</div>; }
