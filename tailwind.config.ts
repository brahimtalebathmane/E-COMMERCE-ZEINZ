import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./src/pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      // Design tokens (2026-12-25 review). Each maps to the CSS variable the
      // admin and storefront already define (globals.css, light + dark), so
      // `text-muted` renders exactly like `text-[var(--muted)]`. Use these in new
      // code instead of arbitrary var() classes or raw palette colours.
      colors: {
        canvas: "var(--background)",
        surface: "var(--card)",
        ink: "var(--foreground)",
        muted: "var(--muted)",
        line: "var(--admin-border)",
        "line-strong": "var(--admin-border-strong)",
        fill: "var(--fill)",
        "fill-strong": "var(--fill-strong)",
        brand: "var(--accent)",
        "brand-soft": "var(--accent-muted)",
        "on-brand": "var(--accent-foreground)",
        danger: "var(--danger)",
        success: "var(--success)",
        warning: "var(--warning)",
        info: "var(--info)",
      },
      borderRadius: {
        card: "14px",
        sheet: "22px",
      },
      fontFamily: {
        sans: [
          "var(--font-arabic)",
          "var(--font-geist-sans)",
          "Segoe UI",
          "Tahoma",
          "sans-serif",
        ],
        mono: ["var(--font-geist-mono)", "ui-monospace", "SFMono-Regular", "Menlo", "Consolas", "monospace"],
      },
    },
  },
  plugins: [],
};

export default config;
