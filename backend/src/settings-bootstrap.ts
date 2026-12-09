/** Side-effect module: applies dashboard-managed settings before any other module reads process.env. */
import {applyVaultToEnv} from './settings-vault';
import {applyStripeMode} from './stripe-mode';
applyVaultToEnv();
/* Stripe live/test switch: picks the key set, the database and Kisi safety before anything connects. */
applyStripeMode();
