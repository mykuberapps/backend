import { Injectable, NestInterceptor, ExecutionContext, CallHandler, Logger } from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { AuditService } from './audit.service';

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AuditInterceptor.name);

  constructor(private readonly auditService: AuditService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const ctx = context.switchToHttp();
    const req = ctx.getRequest();
    const res = ctx.getResponse();

    // Prevent log loop and polling noise by ignoring telemetry/polling routes
    const skipUrls = [
      '/admin/logs',
      '/admin/sentry',
      '/admin/videos/jobs',
      '/admin/videos/queues/stats',
      '/admin/videos/queues/jobs',
    ];
    if (req.url && skipUrls.some(url => req.url.includes(url))) {
      return next.handle();
    }

    const start = Date.now();

    return next.handle().pipe(
      tap({
        next: async () => {
          await this.logRequest(req, res, start, null);
        },
        error: async (err) => {
          await this.logRequest(req, res, start, err);
        },
      }),
    );
  }

  private async logRequest(req: any, res: any, start: number, error: any) {
    try {
      const duration = Date.now() - start;
      const statusCode = error ? (error.status || 500) : res.statusCode;

      // Extract user info (commonly attached to req.user by NestJS passport/auth guards)
      let userId = req.user?.id || req.user?.sub || null;
      let userEmail = req.user?.email || null;
      let userRole = 'guest';

      if (req.user?.role) {
        userRole = req.user.role;
      } else if (req.user) {
        userRole = 'user';
      }

      // Check if it's an authenticated admin request by checking headers
      const adminKey = req.headers['x-admin-api-key'];
      if (adminKey) {
        userRole = 'admin';
        const adminUsername = req.headers['x-admin-username'] || 'Administrator';
        userEmail = `${String(adminUsername).toLowerCase().replace(/\s+/g, '')}@kuber.app`;
        userId = userId || 'admin-session';
      }

      const project = req.url.startsWith('/admin') ? 'backend-admin' : 'backend';
      const action = `API_${req.method}_${req.route?.path || req.url}`;
      
      const ipAddress = (req.headers['x-forwarded-for'] as string) || req.socket?.remoteAddress || null;
      const userAgent = req.headers['user-agent'] || null;

      const detailsObj = {
        url: req.url,
        params: req.params,
        query: req.query,
        durationMs: duration,
        status: statusCode,
        error: error ? (error.message || String(error)) : null,
      };

      await this.auditService.createLog(
        project,
        userId,
        userEmail,
        userRole,
        action,
        JSON.stringify(detailsObj),
        ipAddress,
        userAgent,
      );
    } catch (e: any) {
      this.logger.error(`Failed to execute AuditInterceptor: ${e.message}`);
    }
  }
}
