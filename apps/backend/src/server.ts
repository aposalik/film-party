import { buildApp } from './app.js';
import { ConfigSchema } from './config.js';

const config = ConfigSchema.parse(process.env);
const app = buildApp(config);

await app.listen({ host: config.HOST, port: config.PORT });
