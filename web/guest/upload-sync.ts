// Entry for the guest service worker's Background Sync handler. vite.guest.config.ts bundles this
// (and only src/lib modules) into an IIFE and appends it to sw.js.
import { installUploadSync } from '../src/lib/uploadWorker';

installUploadSync(self as unknown as Parameters<typeof installUploadSync>[0]);
