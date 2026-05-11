import { FastifyInstance } from "fastify";
import prisma from "../db";
import { buildTeamFormSummary, persistFormSummary } from "../services/analytics/formEngine";

export async function formRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/form/:teamId — cached summary or compute fresh
  app.get("/:teamId", async (req, reply) => {
    const { teamId } = req.params as { teamId: string };
    const { refresh } = req.query as { refresh?: string };

    try {
      if (!refresh) {
        const cached = await prisma.formSummary.findFirst({
          where: { teamId },
          orderBy: { asOfDate: "desc" },
        });
        if (cached) {
          const ageH = (Date.now() - cached.asOfDate.getTime()) / 3600_000;
          if (ageH < 24) {
            return { data: cached, cached: true };
          }
        }
      }

      const result = await buildTeamFormSummary(prisma, teamId);
      await persistFormSummary(prisma, result);
      return { data: result, cached: false };
    } catch (err) {
      // The form engine touches game logs and team stats — both
      // can throw if the team has zero recent games or if a Prisma
      // query errors. Surface a soft fallback so the frontend
      // renders "form data unavailable" instead of 500-ing the
      // whole game-detail page.
      req.log.warn({ err, teamId }, "form summary build failed");
      return reply.status(503).send({
        error: true,
        message: "Form data isn't available for this team right now.",
        statusCode: 503,
      });
    }
  });
}
