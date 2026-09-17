import { ExceptionFilter, Catch, ArgumentsHost, HttpException, HttpStatus } from '@nestjs/common';
import { Response } from 'express';
import { SentryService } from './admin/sentry.service';

@Catch()
export class AppExceptionFilter implements ExceptionFilter {
  constructor(private readonly sentryService: SentryService) {}

  catch(exception: any, host: ArgumentsHost) {
    // Log to our self-hosted database
    const message = exception instanceof Error ? exception.message : String(exception);
    const stack = exception instanceof Error ? exception.stack : undefined;
    
    // Extract location/culprit if possible
    let culprit = 'unknown';
    if (stack) {
      const lines = stack.split('\n');
      if (lines.length > 1) {
        culprit = lines[1].trim();
      }
    }

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let level = 'error';

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      if (status >= 400 && status < 500) {
        level = 'warning';
      } else if (status >= 500) {
        level = 'error';
      }
    } else {
      level = 'fatal';
    }

    // Report to our self-hosted DB Sentry Service
    this.sentryService.reportError('backend', message, culprit, stack, level)
      .catch(err => console.error('Failed to log error to database:', err));

    // Send HTTP response if in HTTP context
    if (host.getType() === 'http') {
      const ctx = host.switchToHttp();
      const response = ctx.getResponse<Response>();
      
      const errorResponse = exception instanceof HttpException 
        ? exception.getResponse() 
        : { statusCode: status, message: message, error: 'Internal Server Error' };

      response.status(status).json(
        typeof errorResponse === 'object' 
          ? errorResponse 
          : { statusCode: status, message: errorResponse }
      );
    } else {
      // Just console log in non-HTTP contexts (like worker threads)
      console.error(exception);
    }
  }
}

