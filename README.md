# React + Vite

## Backend foundation

The Phase 8.2 backend foundation is isolated under `server/`.
It is intentionally not connected to the existing frontend or localStorage workflows.

See [server/README.md](server/README.md) for backend setup and commands.

## Playwright smoke tests

Run the isolated browser smoke suite with:

```bash
npm run test:e2e
```

The suite starts Vite explicitly at `http://127.0.0.1:4174` and uses ephemeral Chromium contexts only.
It seeds artificial staff/member data in each test context and does not use the user's normal browser profile or application origin.

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend using TypeScript with type-aware lint rules enabled. Check out the [TS template](https://github.com/vitejs/vite/tree/main/packages/create-vite/template-react-ts) for information on how to integrate TypeScript and [`typescript-eslint`](https://typescript-eslint.io) in your project.
