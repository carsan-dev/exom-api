import { JobsService, enqueueWork, workContext } from '../jobs/jobs.service';
import { boundedMap } from '../jobs/bounded-map';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { MealType, Role } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  countCompletedMealGroups,
  type MealIdentity,
} from '../../common/progress/plan-progress-reconciliation';
import {
  flattenHistoricalMeals,
  historicalDietFor,
  indexDietHistory,
  loadDietHistory,
} from '../../common/progress/diet-history';
import {
  trainingDayStatus,
  type TrainingDayAssignment,
} from '../../common/progress/training-completion';
import { NotificationsService } from './notifications.service';
import {
  NOTIFICATION_TEMPLATE_SCHEDULE_BY_KEY,
  type NotificationTemplateKey,
} from './notification-templates.constants';
import { AutoAssignmentMaterializerService } from '../assignments/auto-assignment-materializer.service';

const TZ = 'Europe/Madrid';
// Pool budget (DATABASE_POOL_MAX default 10): this runs inside a work slot that
// already pins its guard connection, and each reconcile pins one transaction.
// Worst case with WORK_CONCURRENCY 4: 3 FCM slots x 2 (guard + live-users tx)
// + this slot (1 guard + 2) = 9, leaving one connection for HTTP and crons.
// The "= 9" assumes the other slots are FCM; the EMAIL handler
// (modules/email/email.service.ts ~l.122) still retains 3 connections (pending, other scope).
const SCHEDULE_RECONCILE_CONCURRENCY = 2;
const mealReminderSlots = [
  { type: MealType.BREAKFAST, label: 'desayuno' },
  { type: MealType.LUNCH, label: 'comida' },
  { type: MealType.SNACK, label: 'snack' },
  { type: MealType.DINNER, label: 'cena' },
];

@Injectable()
export class NotificationsSchedulerService implements OnModuleInit {
  private readonly logger = new Logger(NotificationsSchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly autoAssignmentMaterializer: AutoAssignmentMaterializerService,
    private readonly jobs: JobsService = new JobsService(prisma),
  ) {}

  onModuleInit() {
    this.jobs.register('NOTIFICATION_SCHEDULE', async (work) => {
      const payload = work.payload;
      if (
        !payload ||
        typeof payload !== 'object' ||
        Array.isArray(payload) ||
        typeof payload.template !== 'string' ||
        typeof payload.slot !== 'number'
      )
        throw new Error('Invalid schedule payload');
      const key = [...NOTIFICATION_TEMPLATE_SCHEDULE_BY_KEY.keys()].find(
        (key) => key === payload.template,
      );
      if (!key) throw new Error('Unknown schedule');
      await this.runScheduledTemplate(key, payload.slot);
    });
  }

  private async reconcileDateForClients(
    clientIds: Iterable<string>,
    date: Date,
  ): Promise<void> {
    const pending = [...new Set(clientIds)];
    await boundedMap(
      pending,
      (clientId) =>
        this.autoAssignmentMaterializer.reconcile(clientId, {
          start: date,
          end: date,
          dates: [date],
        }),
      SCHEDULE_RECONCILE_CONCURRENCY,
    );
  }

  private todayUtcDate(): Date {
    const payload = workContext.getStore()?.payload;
    const value =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload.scheduledAt
        : null;
    const now = typeof value === 'string' ? new Date(value) : new Date();
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
  }

  private addUtcDays(date: Date, days: number): Date {
    const result = new Date(date);
    result.setUTCDate(result.getUTCDate() + days);
    return result;
  }

  private formatDate(date: Date): string {
    return date.toISOString().split('T')[0];
  }

  private localScheduleParts(date: Date, timeZone: string) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    }).formatToParts(date);
    const values = Object.fromEntries(
      parts.map((part) => [part.type, part.value]),
    );
    const weekday = {
      Sun: 0,
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6,
    }[values.weekday ?? ''];

    return {
      dateKey: `${values.year}-${values.month}-${values.day}`,
      time: `${values.hour}:${values.minute}`,
      weekday: weekday ?? -1,
    };
  }

  private previousWeekRange(referenceDate: Date) {
    const day = referenceDate.getUTCDay();
    const daysSinceMonday = day === 0 ? 6 : day - 1;
    const currentMonday = this.addUtcDays(referenceDate, -daysSinceMonday);
    const start = this.addUtcDays(currentMonday, -7);
    const end = this.addUtcDays(currentMonday, -1);

    return { start, end };
  }

  private buildClientName(client: {
    email?: string | null;
    profile?: {
      first_name?: string | null;
      last_name?: string | null;
    } | null;
  }) {
    const fullName = [client.profile?.first_name, client.profile?.last_name]
      .filter(Boolean)
      .join(' ')
      .trim();

    return fullName || client.email || 'Cliente';
  }

  private async resolveSender(): Promise<string | null> {
    const id = await this.notifications.findSystemSenderId();
    if (!id) {
      throw new Error('SYSTEM_SENDER_UNAVAILABLE');
    }
    return id;
  }

  private async activeClientIds(): Promise<Set<string>> {
    const rows = await this.prisma.user.findMany({
      where: { role: Role.CLIENT, is_active: true },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  @Cron('* * * * *', { timeZone: TZ })
  async runScheduledNotifications() {
    const now = new Date();
    const keys = Array.from(NOTIFICATION_TEMPLATE_SCHEDULE_BY_KEY.keys());
    const storedSchedules =
      await this.prisma.notificationTemplateSchedule.findMany({
        where: { template_key: { in: keys } },
      });
    const storedByKey = new Map(
      storedSchedules.map((schedule) => [schedule.template_key, schedule]),
    );

    for (const [key, definition] of NOTIFICATION_TEMPLATE_SCHEDULE_BY_KEY) {
      const stored = storedByKey.get(key);
      const enabled = stored?.enabled ?? true;
      if (!enabled) continue;

      const timeZone = stored?.timezone || definition.defaultTimezone;
      const times =
        stored?.times && stored.times.length > 0
          ? stored.times
          : definition.defaultTimes;
      const weekday = stored?.weekday ?? definition.defaultWeekday ?? null;
      let localParts: ReturnType<typeof this.localScheduleParts>;

      try {
        localParts = this.localScheduleParts(now, timeZone);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Invalid schedule timezone';
        this.logger.warn(`[cron] invalid timezone for ${key}: ${message}`);
        continue;
      }

      if (definition.kind === 'weekly' && localParts.weekday !== weekday) {
        continue;
      }

      const timeIndex = times.indexOf(localParts.time);
      if (timeIndex === -1) {
        continue;
      }

      const runKey = key + ':' + localParts.dateKey + ':' + localParts.time;
      await enqueueWork(
        this.prisma,
        'schedule:' + runKey,
        'NOTIFICATION_SCHEDULE',
        { template: key, slot: timeIndex, scheduledAt: now.toISOString() },
      );
    }
  }

  private async runScheduledTemplate(
    key: NotificationTemplateKey,
    timeIndex: number,
  ) {
    switch (key) {
      case 'training_reminder_daily':
        return this.remindDailyTraining();
      case 'diet_reminder_meal': {
        const slot = mealReminderSlots[timeIndex] ?? mealReminderSlots[0];
        return this.remindMeal(slot.type, slot.label);
      }
      case 'recap_reminder_weekly':
        return this.remindWeeklyRecap();
      case 'streak_at_risk':
        return this.warnStreakAtRisk();
      case 'admin_weekly_summary':
        return this.weeklyClientSummaryToAdmin();
      default:
        return undefined;
    }
  }

  private async remindDailyTraining() {
    const sender = await this.resolveSender();
    if (!sender) return;

    const today = this.todayUtcDate();
    const todayKey = this.formatDate(today);
    const active = await this.activeClientIds();
    if (active.size === 0) return;
    await this.reconcileDateForClients(active, today);

    const assignments = await this.prisma.planAssignment.findMany({
      where: {
        date: today,
        OR: [{ trainings: { some: {} } }, { training_id: { not: null } }],
        is_rest_day: false,
        client_id: { in: [...active] },
      },
      select: { client_id: true },
    });

    if (assignments.length === 0) return;

    const clientIds = assignments.map((a) => a.client_id);

    const completed = await this.prisma.dayProgress.findMany({
      where: {
        date: today,
        client_id: { in: clientIds },
        training_completed: true,
      },
      select: { client_id: true },
    });
    const completedSet = new Set(completed.map((c) => c.client_id));
    const pending = clientIds.filter((id) => !completedSet.has(id));

    if (pending.length === 0) return;

    this.logger.log(`[cron] remindDailyTraining → ${pending.length} clients`);
    await this.notifications.sendInternalTemplate(
      sender,
      pending,
      'training_reminder_daily',
      { date: todayKey },
      {
        title: 'Tu entreno de hoy te espera',
        body: 'Abre la app y empieza cuando puedas.',
        route: `/trainings?date=${todayKey}`,
      },
      { type: 'training_reminder' },
    );
  }

  private async remindMeal(mealType: MealType, label: string) {
    const sender = await this.resolveSender();
    if (!sender) return;

    const today = this.todayUtcDate();
    const todayKey = this.formatDate(today);
    const active = await this.activeClientIds();
    if (active.size === 0) return;
    await this.reconcileDateForClients(active, today);

    const assignments = await this.prisma.planAssignment.findMany({
      where: {
        date: today,
        diet_id: { not: null },
        is_rest_day: false,
        client_id: { in: [...active] },
      },
      select: { client_id: true, diet_id: true },
    });

    if (assignments.length === 0) return;

    const dietIds = [
      ...new Set(
        assignments
          .map((a) => a.diet_id)
          .filter((d): d is string => Boolean(d)),
      ),
    ];

    const meals = await this.prisma.meal.findMany({
      where: { diet_id: { in: dietIds }, type: mealType },
      select: { id: true, diet_id: true, parent_meal_id: true },
    });

    const mealsByDiet = new Map<string, MealIdentity[]>();
    for (const m of meals) {
      const list = mealsByDiet.get(m.diet_id) ?? [];
      list.push(m);
      mealsByDiet.set(m.diet_id, list);
    }

    const clientIds = assignments.map((a) => a.client_id);
    const progress = await this.prisma.dayProgress.findMany({
      where: { date: today, client_id: { in: clientIds } },
      select: { client_id: true, meals_completed: true },
    });
    const progressByClient = new Map(
      progress.map((p) => [p.client_id, new Set(p.meals_completed)]),
    );

    const pending: string[] = [];
    const history = indexDietHistory(
      await loadDietHistory(this.prisma, clientIds, today),
    );
    for (const a of assignments) {
      if (!a.diet_id) continue;
      const historicalDiet = historicalDietFor(history, { ...a, date: today });
      const assignedMeals = historicalDiet
        ? flattenHistoricalMeals(historicalDiet).filter(
            (meal) => meal.type === mealType,
          )
        : (mealsByDiet.get(a.diet_id) ?? []);
      const groupCount = new Set(
        assignedMeals.map((meal) => meal.parent_meal_id ?? meal.id),
      ).size;
      if (groupCount === 0) continue;
      const done = progressByClient.get(a.client_id) ?? new Set<string>();
      if (countCompletedMealGroups([...done], assignedMeals) === groupCount)
        continue;
      pending.push(a.client_id);
    }

    if (pending.length === 0) return;

    this.logger.log(
      `[cron] remindMeal(${mealType}) → ${pending.length} clients`,
    );
    await this.notifications.sendInternalTemplate(
      sender,
      pending,
      'diet_reminder_meal',
      { mealLabel: label, date: todayKey },
      {
        title: 'Hora de tu ' + label,
        body: 'Revisa tu plan y registra la comida cuando termines.',
        route: `/diets?date=${todayKey}`,
      },
      { type: 'diet_reminder' },
    );
  }

  private async remindWeeklyRecap() {
    const sender = await this.resolveSender();
    if (!sender) return;

    const today = this.todayUtcDate();
    // Week starts Monday: subtract 6 days from Sunday to get Monday
    const weekStart = new Date(today);
    weekStart.setUTCDate(weekStart.getUTCDate() - 6);

    const clients = await this.prisma.user.findMany({
      where: { role: Role.CLIENT, is_active: true },
      select: { id: true },
    });

    if (clients.length === 0) return;

    const existing = await this.prisma.weeklyRecap.findMany({
      where: {
        week_start_date: weekStart,
        client_id: { in: clients.map((c) => c.id) },
        submitted_at: { not: null },
      },
      select: { client_id: true },
    });
    const done = new Set(existing.map((e) => e.client_id));
    const pending = clients.filter((c) => !done.has(c.id));

    if (pending.length === 0) return;

    this.logger.log(`[cron] remindWeeklyRecap → ${pending.length} clients`);
    await this.notifications.sendInternalTemplate(
      sender,
      pending.map((p) => p.id),
      'recap_reminder_weekly',
      {},
      {
        title: 'Completa tu recap semanal',
        body: 'Cuéntanos cómo fue tu semana antes del domingo.',
        route: '/recap',
      },
      { type: 'recap_reminder' },
    );
  }

  private async warnStreakAtRisk() {
    const sender = await this.resolveSender();
    if (!sender) return;

    const today = this.todayUtcDate();
    const streaks = await this.prisma.streak.findMany({
      where: {
        current_days: { gt: 0 },
        last_active_date: { lt: today },
        client: {
          is: {
            role: Role.CLIENT,
            is_active: true,
          },
        },
      },
      select: { client_id: true, current_days: true },
    });

    if (streaks.length === 0) return;
    await this.reconcileDateForClients(
      streaks.map((streak) => streak.client_id),
      today,
    );

    const activeAssignments = await this.prisma.planAssignment.findMany({
      where: {
        date: today,
        client_id: { in: streaks.map((streak) => streak.client_id) },
        is_rest_day: false,
        OR: [
          { trainings: { some: {} } },
          { training_id: { not: null } },
          { diet_id: { not: null } },
        ],
      },
      select: { client_id: true },
    });
    const activeToday = new Set(
      activeAssignments.map((assignment) => assignment.client_id),
    );
    if (activeToday.size === 0) return;

    const progress = await this.prisma.dayProgress.findMany({
      where: {
        date: today,
        client_id: { in: [...activeToday] },
      },
      select: {
        client_id: true,
        training_completed: true,
        exercises_completed: true,
        meals_completed: true,
      },
    });
    const completedToday = new Set(
      progress
        .filter(
          (entry) =>
            entry.training_completed ||
            (Array.isArray(entry.exercises_completed) &&
              entry.exercises_completed.length > 0) ||
            entry.meals_completed.length > 0,
        )
        .map((entry) => entry.client_id),
    );
    const pending = streaks.filter(
      (streak) =>
        activeToday.has(streak.client_id) &&
        !completedToday.has(streak.client_id),
    );

    if (pending.length === 0) return;

    this.logger.log(`[cron] warnStreakAtRisk → ${pending.length} clients`);
    await boundedMap(pending, (streak) =>
      this.notifications.sendInternalTemplate(
        sender,
        [streak.client_id],
        'streak_at_risk',
        { days: streak.current_days },
        {
          title: `No pierdas tu racha de ${streak.current_days} días`,
          body: 'Registra tu progreso de hoy para mantenerla activa.',
          route: '/',
        },
        { type: 'streak_at_risk' },
      ),
    );
  }

  private async weeklyClientSummaryToAdmin() {
    const sender = await this.resolveSender();
    if (!sender) return;

    const { start, end } = this.previousWeekRange(this.todayUtcDate());
    const assignments = await this.prisma.adminClientAssignment.findMany({
      where: {
        is_active: true,
        admin: {
          is: {
            role: Role.ADMIN,
            is_active: true,
          },
        },
        client: {
          is: {
            role: Role.CLIENT,
            is_active: true,
          },
        },
      },
      select: {
        admin_id: true,
        client_id: true,
        client: {
          select: {
            email: true,
            profile: {
              select: {
                first_name: true,
                last_name: true,
              },
            },
          },
        },
      },
    });

    if (assignments.length === 0) return;

    const clientIds = [...new Set(assignments.map((row) => row.client_id))];
    const [plans, progress] = await Promise.all([
      this.prisma.planAssignment.findMany({
        where: {
          client_id: { in: clientIds },
          date: { gte: start, lte: end },
          is_rest_day: false,
          OR: [
            { trainings: { some: {} } },
            { training_id: { not: null } },
            { diet_id: { not: null } },
          ],
        },
        select: {
          client_id: true,
          date: true,
          training_id: true,
          diet_id: true,
          training_completion_mode: true,
          trainings: {
            orderBy: { position: 'asc' },
            select: { training_id: true },
          },
          diet: {
            select: {
              meals: {
                select: { id: true, parent_meal_id: true },
              },
            },
          },
        },
      }),
      this.prisma.dayProgress.findMany({
        where: {
          client_id: { in: clientIds },
          date: { gte: start, lte: end },
        },
        select: {
          client_id: true,
          date: true,
          training_completed: true,
          trainings_completed: true,
          meals_completed: true,
        },
      }),
    ]);

    const summaryByClient = new Map<
      string,
      {
        trainingsAssigned: number;
        trainingsCompleted: number;
        trainingDaysAssigned: number;
        trainingDaysCompleted: number;
        mealsAssigned: number;
        mealsCompleted: number;
        trainingIdsByDate: Map<string, Set<string>>;
        trainingDayByDate: Map<string, TrainingDayAssignment>;
        mealsByDate: Map<string, MealIdentity[]>;
      }
    >();
    const ensureSummary = (clientId: string) => {
      let summary = summaryByClient.get(clientId);
      if (!summary) {
        summary = {
          trainingsAssigned: 0,
          trainingsCompleted: 0,
          trainingDaysAssigned: 0,
          trainingDaysCompleted: 0,
          mealsAssigned: 0,
          mealsCompleted: 0,
          trainingIdsByDate: new Map(),
          trainingDayByDate: new Map(),
          mealsByDate: new Map(),
        };
        summaryByClient.set(clientId, summary);
      }
      return summary;
    };

    const history = indexDietHistory(
      await loadDietHistory(this.prisma, clientIds, start, end),
    );
    for (const plan of plans) {
      const summary = ensureSummary(plan.client_id);
      const trainingIds = plan.trainings.length
        ? plan.trainings.map((link) => link.training_id)
        : plan.training_id
          ? [plan.training_id]
          : [];
      if (trainingIds.length > 0) {
        summary.trainingsAssigned += trainingIds.length;
        summary.trainingDaysAssigned += 1;
        summary.trainingDayByDate.set(this.formatDate(plan.date), {
          training_id: plan.training_id,
          training_completion_mode: plan.training_completion_mode,
          trainings: plan.trainings,
        });
        summary.trainingIdsByDate.set(
          this.formatDate(plan.date),
          new Set(trainingIds),
        );
      }

      const historicalDiet = historicalDietFor(history, plan);
      const meals = historicalDiet
        ? flattenHistoricalMeals(historicalDiet)
        : (plan.diet?.meals ?? []);
      if (meals.length > 0) {
        summary.mealsAssigned += new Set(
          meals.map((meal) => meal.parent_meal_id ?? meal.id),
        ).size;
        summary.mealsByDate.set(this.formatDate(plan.date), meals);
      }
    }

    for (const entry of progress) {
      const summary = ensureSummary(entry.client_id);
      const trainingIds = summary.trainingIdsByDate.get(
        this.formatDate(entry.date),
      );
      if (trainingIds) {
        // Same day semantics as the calendar week summary: mode-aware.
        if (
          trainingDayStatus(
            summary.trainingDayByDate.get(this.formatDate(entry.date)),
            entry,
          ).completed
        )
          summary.trainingDaysCompleted += 1;
        const completedIds = entry.trainings_completed.filter((trainingId) =>
          trainingIds.has(trainingId),
        );
        summary.trainingsCompleted +=
          completedIds.length > 0
            ? completedIds.length
            : entry.training_completed
              ? 1
              : 0;
      }

      const assignedMeals = summary.mealsByDate.get(
        this.formatDate(entry.date),
      );
      if (!assignedMeals) {
        continue;
      }

      summary.mealsCompleted += countCompletedMealGroups(
        entry.meals_completed,
        assignedMeals,
      );
    }

    this.logger.log(
      `[cron] weeklyClientSummaryToAdmin -> ${assignments.length} assignments`,
    );
    await boundedMap(assignments, (assignment) => {
      const summary = ensureSummary(assignment.client_id);
      const clientName = this.buildClientName(assignment.client);

      return this.notifications.sendInternalTemplate(
        sender,
        [assignment.admin_id],
        'admin_weekly_summary',
        {
          clientName,
          clientId: assignment.client_id,
          trainingsCompleted: summary.trainingsCompleted,
          trainingsAssigned: summary.trainingsAssigned,
          trainingDaysCompleted: summary.trainingDaysCompleted,
          trainingDaysAssigned: summary.trainingDaysAssigned,
          mealsCompleted: summary.mealsCompleted,
          mealsAssigned: summary.mealsAssigned,
        },
        {
          title: 'Resumen semanal de cliente',
          body: `${clientName}: ${summary.trainingDaysCompleted}/${summary.trainingDaysAssigned} días con entreno, ${summary.mealsCompleted}/${summary.mealsAssigned} comidas`,
          route: `/admin/clients/${assignment.client_id}`,
        },
        {
          type: 'weekly_summary',
          client_id: assignment.client_id,
          week_start: this.formatDate(start),
          week_end: this.formatDate(end),
        },
      );
    });
  }
}
