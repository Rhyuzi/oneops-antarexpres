/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./index.html', './src/**/*.{vue,ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // AX Core brand red (logo tile, theme-color #B71C1C = brand-600). Primary
        // actions, links, active / selected states. Errors stay on `rose`, info
        // notices on `sky`, so a red accent is never mistaken for an error.
        brand: {
          50: '#FEF2F2',
          100: '#FDE2E2',
          200: '#FBC9C9',
          300: '#F5A3A3',
          400: '#EB6D6D',
          500: '#D93A3A',
          600: '#B71C1C',
          700: '#9B1414',
          800: '#801313',
          900: '#6A1414',
          950: '#3A0606',
        },
      },
    },
  },
  plugins: [],
}
