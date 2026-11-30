import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { AppShell } from "@/components/shell/AppShell";
import "./globals.css";

const inter = localFont({
  src: "./fonts/InterVariable.woff2",
  display: "swap",
  fallback: ["Nirmala UI", "Kohinoor Devanagari", "Noto Sans Devanagari", "sans-serif"],
  variable: "--font-inter",
});

export const metadata: Metadata = {
  title: "Giggs - Home Services Marketplace",
  description: "Marketplace for home-service workers in India with guaranteed warranty and direct dispatch.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className={inter.variable}>
      <body className="antialiased min-h-[100dvh]">
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
