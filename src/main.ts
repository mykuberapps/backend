import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { JsonLoggerService } from './utils/json-logger.service';

(BigInt.prototype as any).toJSON = function () {
  return this.toString();
};

async function bootstrap() {
  const runMode = process.env.RUN_MODE || 'api';
  const logger = new JsonLoggerService();

  if (runMode === 'worker') {
    logger.log('Mode: worker (Transcoder Engine Standalone Context)', 'STARTUP');
    const app = await NestFactory.createApplicationContext(AppModule, { logger });
    app.enableShutdownHooks();
    logger.log('Standalone Application Context running.', 'STARTUP');
  } else {
    logger.log('Mode: api (HTTP API Server)', 'STARTUP');
    const app = await NestFactory.create(AppModule, { logger });
    app.enableCors();
    app.enableShutdownHooks();
    await app.listen(process.env.PORT ?? 3000, '0.0.0.0');
    logger.log(`HTTP Server listening on port ${process.env.PORT ?? 3000}`, 'STARTUP');
  }
}
bootstrap();
// Trigger reload

