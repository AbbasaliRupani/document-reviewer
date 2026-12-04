import type {ReactNode} from 'react';
import './globals.css';
export const metadata={title:'Document Review',description:'Evidence-based document extraction and review'};
export default function Layout({children}:{children:ReactNode}){return <html lang="en"><body>{children}</body></html>;}
