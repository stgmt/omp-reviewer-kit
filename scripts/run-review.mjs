#!/usr/bin/env node
import { isMainModule } from '../src/infra/main-module.mjs';

if (isMainModule(import.meta.url)) {
  const { main } = await import('./review-application.mjs');
  await main(process.argv.slice(2));
}
