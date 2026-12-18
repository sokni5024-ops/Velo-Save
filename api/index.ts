import { createApiApp } from '../server/app.ts';

export const config = {
  maxDuration: 60,
};

const app = createApiApp();

export default app;
