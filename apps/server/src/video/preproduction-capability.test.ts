import { expect, it, vi } from "vitest";

// Exercise the actual Hono handler without opening a port or starting the
// scheduler, router jobs, database seeding or remote skill synchronization.
const serve = vi.hoisted(() => vi.fn<(options: { fetch(request: Request): Response | Promise<Response> }) => void>());
vi.mock("@hono/node-server", () => ({ serve }));
vi.mock("../trpc/router.js", () => ({ appRouter: {} }));
vi.mock("../service/gateway.js", async () => ({ serviceGateway: new (await import("hono")).Hono() }));
vi.mock("@workloom/db", () => ({ getOwnerPool: vi.fn() }));
vi.mock("@workloom/base/evolve", () => ({ registerFeedbackEnumsFromDisk: vi.fn().mockResolvedValue([]) }));

it("advertises bound preproduction operations separately from service Film and authorization", async () => {
  vi.stubEnv("SKILL_DIST_REGISTRY_URL", undefined);
  vi.stubEnv("WORKLOOM_RENDER_SIGNING_SECRET", undefined);
  vi.stubEnv("HR_DEFER_RENDER", "1");
  try {
    await import("../index.js");
    const response = await serve.mock.calls[0]![0].fetch(new Request("http://127.0.0.1/health/product"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      schemaVersion: "workloom.service-product/v1", productId: "workloom-ai-video-edit",
      videoStudio: { preproductionCheckpoint: 1, narrativeEarlyCheckpoint: 1, serviceFilm: 1, deferRender: true, renderSigning: { ready: false } },
    });
  } finally {
    vi.unstubAllEnvs();
  }
}, 30_000);
