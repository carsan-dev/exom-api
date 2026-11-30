import { Controller, Get, Head, Req, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { MediaFallbackService } from './media-fallback.service';

/**
 * Read fallback for R2 media when Cloudflare IPs are blocked (MF-D1..D7).
 * Public: `<img>`/`<video>` cannot send Authorization; the presigned URL in
 * `src` is the credential. Excluded from OpenAPI because the body is the raw
 * object, not the JSON envelope every documented operation declares.
 */
@ApiExcludeController()
@Public()
@Controller('media')
export class MediaFallbackController {
  constructor(private readonly media: MediaFallbackService) {}

  // Declared before GET: Express would otherwise answer HEAD with the GET route.
  @Head('r2')
  head(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.media.serve(req, res, 'HEAD');
  }

  @Get('r2')
  get(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.media.serve(req, res, 'GET');
  }
}
