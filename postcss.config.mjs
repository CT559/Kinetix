/**
 * postcss.config.mjs
 * Tailwind CSS v4 dùng plugin PostCSS riêng — không còn tailwind.config.js
 * theo kiểu v3. Toàn bộ content-scanning là tự động.
 */
const config = {
  plugins: {
    "@tailwindcss/postcss": {},
  },
};

export default config;
