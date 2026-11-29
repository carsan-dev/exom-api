import { HealthController, HealthService } from './health/health.controller';
import { Module } from '@nestjs/common';
import { JobsModule } from './modules/jobs/jobs.module';
import { DomainWorkModule } from './modules/jobs/domain-work.module';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './prisma/prisma.module';
import { FirebaseAuthGuard } from './common/guards/firebase-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';

// Modules
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { ProfileModule } from './modules/profile/profile.module';
import { TrainingsModule } from './modules/trainings/trainings.module';
import { ExercisesModule } from './modules/exercises/exercises.module';
import { DietsModule } from './modules/diets/diets.module';
import { MealsModule } from './modules/meals/meals.module';
import { IngredientsModule } from './modules/ingredients/ingredients.module';
import { AssignmentsModule } from './modules/assignments/assignments.module';
import { ProgressModule } from './modules/progress/progress.module';
import { CalendarModule } from './modules/calendar/calendar.module';
import { MetricsModule } from './modules/metrics/metrics.module';
import { RecapsModule } from './modules/recaps/recaps.module';
import { ChallengesModule } from './modules/challenges/challenges.module';
import { AchievementsModule } from './modules/achievements/achievements.module';
import { StreaksModule } from './modules/streaks/streaks.module';
import { FeedbackModule } from './modules/feedback/feedback.module';
import { UploadsModule } from './modules/uploads/uploads.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { ApprovalRequestsModule } from './modules/approval-requests/approval-requests.module';
import { PublicConfigModule } from './modules/public-config/public-config.module';
import { ProgressPhotosModule } from './modules/progress-photos/progress-photos.module';
import { AdherenceConfigModule } from './modules/adherence/adherence-config.module';
import { ClientFollowUpTasksModule } from './modules/client-followup-tasks/client-followup-tasks.module';
import { BaseServiceModule } from './modules/base-service/base-service.module';
import { MediaFallbackModule } from './modules/media-fallback/media-fallback.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: process.env.NODE_ENV === 'test',
    }),
    ScheduleModule.forRoot(
      process.env.NODE_ENV === 'test' &&
        process.env.HOST === '127.0.0.1' &&
        process.env.EXOM_SMOKE_DISABLE_SCHEDULERS === '1'
        ? { cronJobs: false, intervals: false, timeouts: false }
        : undefined,
    ),
    PrismaModule,
    JobsModule,
    DomainWorkModule,
    AuthModule,
    UsersModule,
    ProfileModule,
    TrainingsModule,
    ExercisesModule,
    DietsModule,
    MealsModule,
    IngredientsModule,
    AssignmentsModule,
    ProgressModule,
    CalendarModule,
    MetricsModule,
    RecapsModule,
    ChallengesModule,
    AchievementsModule,
    StreaksModule,
    FeedbackModule,
    UploadsModule,
    NotificationsModule,
    DashboardModule,
    ApprovalRequestsModule,
    PublicConfigModule,
    ProgressPhotosModule,
    AdherenceConfigModule,
    ClientFollowUpTasksModule,
    BaseServiceModule,
    MediaFallbackModule,
  ],
  controllers: [HealthController],
  providers: [
    HealthService,
    {
      provide: APP_GUARD,
      useClass: FirebaseAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
  ],
})
export class AppModule {}
