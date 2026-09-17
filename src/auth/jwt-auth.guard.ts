import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { PrismaService } from '../prisma.service';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const token = this.extractTokenFromHeader(request);
    if (!token) {
      throw new UnauthorizedException('Authentication token is required');
    }
    try {
      const payload = await this.jwtService.verifyAsync(token);
      
      // Look up session in DB to ensure it's ACTIVE
      const session = await this.prisma.session.findFirst({
        where: { accessToken: token },
        include: { user: true }
      });

      if (!session || session.status !== 'ACTIVE') {
        throw new UnauthorizedException('Session is inactive or has been revoked');
      }

      if (session.user.isBanned) {
        throw new UnauthorizedException(`Account suspended: ${session.user.banReason || 'Policy violation'}`);
      }

      // Attach user payload to the request object
      request['user'] = payload;
    } catch (err) {
      if (err instanceof UnauthorizedException) {
        throw err;
      }
      throw new UnauthorizedException('Invalid or expired session token');
    }
    return true;
  }

  private extractTokenFromHeader(request: Request): string | undefined {
    const [type, token] = request.headers.authorization?.split(' ') ?? [];
    return type === 'Bearer' ? token : undefined;
  }
}
