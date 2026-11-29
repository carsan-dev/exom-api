import { Module } from '@nestjs/common';
import { UploadsModule } from '../uploads/uploads.module';
import { MediaFallbackBudget } from './media-fallback-budget';
import { MediaFallbackController } from './media-fallback.controller';
import { MediaFallbackService } from './media-fallback.service';

@Module({
  imports: [UploadsModule],
  controllers: [MediaFallbackController],
  providers: [MediaFallbackService, MediaFallbackBudget],
})
export class MediaFallbackModule {}
