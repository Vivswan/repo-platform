// The gate judges only what its `needs` list names, and GitHub has no "needs every job", so a gating job dropped from
// the list keeps running and gates nothing; the list is compared with the job set here. The check's NAME is GitHub's
// literal surface too: a renamed gate job leaves branch protection waiting forever while every job stays green.
//
//   name: or strategy: on the gate  -> the check run posts under that name or a matrix suffix, never as the required context
//   if: other than always()         -> a failed dependency SKIPS the gate, and GitHub reads a skipped required check as satisfied
//   a conditional job off allowed-skips -> its skip fails the gate on every run its condition excludes
//
// The skeleton's one exception is a private repository's nightly, which runs no job: its gate stands down on that
// run alone, by an event and a visibility no failed dependency changes. A needed job that runs wherever the gate
// does never skips under it, so it stays off allowed-skips and an all-skipped run still cannot pass.
//
// The gate's two steps (uv fetching a python, alls-green judging) are spelled three times: the skeleton's job, ci.yml's,
// and the last two steps of ci.yml's bare-runner job, where the gate runs in the baseline container. One test holds
// the three equal, so a python or a pin bumped in one copy fails until the other two follow.

import { expect, test } from "bun:test";
import { parse as parseYaml } from "yaml";
import { CHECK_NAME } from "../../.github/scripts/shared/all_green.ts";
import { sectionEntries } from "../../.github/scripts/sync/writer/settings_layers.ts";
import { calledFunctions, evaluateCondition } from "../shared/github_expression.ts";
import { shippedSource } from "../shared/shipped_source.ts";

interface Step {
  if?: string;
  uses?: string;
  with?: { "allowed-skips"?: string; [input: string]: unknown };
}

interface Job {
  needs?: string | string[];
  if?: string;
  name?: string;
  strategy?: unknown;
  steps?: Step[];
}
type Rule = { type: string; parameters?: { required_status_checks?: { context: string }[] } };

/** One run a workflow can start: a trigger it declares, in a public or a private repository. */
interface Run {
  event: string;
  isPrivate: boolean;
}

interface Workflow {
  jobs: Record<string, Job>;
  runs: Run[];
}

/** The workflow's jobs and every run it can start. */
function workflowOf(rel: string): Workflow {
  const { on, jobs } = parseYaml(shippedSource(rel)) as { on: object; jobs: Record<string, Job> };
  const runs = Object.keys(on).flatMap((event) => [
    { event, isPrivate: false },
    { event, isPrivate: true },
  ]);
  return { jobs, runs };
}

/** Whether the job's condition lets it run, its needs aside; a condition reading `needs` is refused by the parser. */
function runsOn(job: Job | undefined, run: Run): boolean {
  if (job?.if === undefined) return true;

  return evaluateCondition(job.if, {
    "github.event_name": run.event,
    "github.event.repository.private": run.isPrivate,
  });
}

const needsOf = (job: Job | undefined): string[] =>
  typeof job?.needs === "string" ? [job.needs] : (job?.needs ?? []);

/** The steps as every copy of the gate spells them: a step's own `if` dropped (the container's run after a failure),
 *  and the judging step's inputs too, since they are each copy's own needs context and allowed-skips. */
function gateSteps(steps: Step[] = []): Step[] {
  return steps.map(({ if: _condition, with: inputs, ...step }) =>
    step.uses?.startsWith("re-actors/alls-green@") ? step : { ...step, with: inputs },
  );
}

const ownCi = workflowOf(".github/workflows/ci.yml");
const fleetCi = workflowOf("files/base/.github/workflows/ci.yml");
const ci = ownCi.jobs;

test("ci.yml's gate needs exactly the jobs that do not ride behind it", () => {
  const reachesGate = (name: string, seen = new Set<string>()): boolean =>
    needsOf(ci[name]).some(
      (dep) => dep === CHECK_NAME || (!seen.has(dep) && reachesGate(dep, seen.add(dep))),
    );
  const gating = Object.keys(ci).filter((name) => name !== CHECK_NAME && !reachesGate(name));
  expect(needsOf(ci[CHECK_NAME]).sort()).toEqual(gating.sort());
});

test.each([
  ["ci.yml", ownCi],
  ["the skeleton", fleetCi],
])(
  "%s's allowed-skips names exactly the needed jobs that skip on a run the gate judges",
  (_, { jobs, runs }) => {
    const judged = runs.filter((run) => runsOn(jobs[CHECK_NAME], run));
    const conditional = needsOf(jobs[CHECK_NAME]).filter((name) =>
      judged.some((run) => !runsOn(jobs[name], run)),
    );
    const allowed = jobs[CHECK_NAME]?.steps
      ?.map((step) => step.with?.["allowed-skips"])
      .find((value) => value !== undefined);
    expect(allowed?.split(/[\s,]+/).sort()).toEqual(conditional.sort());
  },
);

test("both gate jobs post the check as CHECK_NAME, fail closed, and the override ruleset requires that context", () => {
  const main = sectionEntries(
    parseYaml(shippedSource("files/settings/override.yml")),
    "rulesets",
  ).find((ruleset) => ruleset.name === "main");
  const contexts = (main?.rules as Rule[] | undefined)
    ?.find((rule) => rule.type === "required_status_checks")
    ?.parameters?.required_status_checks?.map((check) => check.context);
  const gate = ({ jobs, runs }: Workflow) => {
    const job = jobs[CHECK_NAME];
    return job === undefined
      ? "no such job"
      : {
          name: job.name,
          strategy: job.strategy,
          functions: calledFunctions(String(job.if ?? "")),
          standsDownOn: runs.filter((run) => !runsOn(job, run)),
        };
  };
  const posted = { name: undefined, strategy: undefined, functions: ["always"], standsDownOn: [] };
  expect({ ci: gate(ownCi), skeleton: gate(fleetCi), contexts }).toEqual({
    ci: posted,
    skeleton: { ...posted, standsDownOn: [{ event: "schedule", isPrivate: true }] },
    contexts: [CHECK_NAME],
  });
});

test.each([
  ["ci.yml's gate", ci[CHECK_NAME]?.steps],
  ["the bare container's gate", ci["bare-runner"]?.steps?.slice(-2)],
])(
  "%s spells the skeleton's gate steps, but for the step conditions and the judging step's inputs",
  (_, steps) => {
    const skeleton = gateSteps(fleetCi.jobs[CHECK_NAME]?.steps);
    expect(skeleton).toHaveLength(2);
    expect(gateSteps(steps)).toEqual(skeleton);
  },
);
