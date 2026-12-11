import type { Metadata, Viewport } from "next";
import { Inter } from "next/font/google";
import { AppShell } from "@/components/shell/AppShell";
import { getPublicPlatformSettings } from "@/lib/platform-settings";
import { getServerComponentActor } from "@/lib/server-auth";
import "./globals.css";

export const dynamic = "force-dynamic";

const inter = Inter({
  subsets: ["latin"],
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

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const [settings, actor] = await Promise.all([
    getPublicPlatformSettings(),
    getServerComponentActor(),
  ]);

  return (
    <html lang="en" className={inter.variable}>
      <body className="antialiased min-h-[100dvh]">
        <AppShell settings={settings} actorRole={actor?.role ?? null}>
          {children}
        </AppShell>
      </body>
    </html>
  );
}
