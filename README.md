# DSH Better Workflows

**The quality of a review depends on the model. Whether the review runs at all should not.**

Write a multi-agent workflow in JavaScript, save it in your repository and run it inside [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Follow each stage in chat, open a child session or inspect the result later.

## Why workflows?

OpenSpec can put two reviews on a checklist. It won’t dispatch the reviewers or stop a summary from going out if one report is missing. Leaving dispatch to the model makes those steps optional in practice.

For required checks, launch the saved workflow directly. In the [example below](#try-a-two-stage-review), the script starts both reviewers in parallel and only asks for a summary if both return notes.

**Why not Taskflow?** [Taskflow’s Codex runner](https://github.com/heggria/taskflow/blob/v1.0.0/packages/taskflow-hosts/src/codex-runner.ts#L4) starts a separate `codex exec` process per agent task. This plugin uses DSH’s native subagents. The same three-agent review runs inside your existing harness, without starting three more CLI processes.

## Inside a DSH session

Expand the completed turn, then **Analysis completed**. Select **Inspect** to open the run in the sidebar.

![Shopping cart review in DSH chat with two reviewers, a summary agent and the final finding](docs/session.png)

[Session log excerpt](docs/session.jsonl) · The screenshots use an isolated demo repository and scripted agent replies. The chat view replays the recorded workflow events.

## What the fork adds

[Upstream removed the workflow engine, `workflow`, `ralph` and the run card](https://github.com/deepseek-ai/deepseek-harness/blob/cfe24186a1f67b8445b3306e5a5fdb8e04011f5e/docs/upgrade-guide/v0.3.0-rc.3/workflow-ralph-removal/guide.md). This fork restores them and adds:

- **Catalog:** edit, save and launch workflows with JSON arguments.
- **Run inspector:** revisit stages, timing, logs and results from the session.
- **[Persistent workflows](#persistent-workflows):** recover checkpointed runs after a restart.

<details>
<summary>View the run inspector and catalog</summary>

<img src="docs/run.png" width="564" alt="Run inspector with the review stages expanded">
<img src="docs/catalog.png" width="564" alt="Catalog editor with the saved review-diff workflow">

</details>

## Try a two-stage review

**Requires DSH 0.4.0-rc.2 and Node.js ^22.19.0 or >=24.0.0.** Choose **Plugins → Add plugin** and select the cloned repository, or include `dsh-workflows` in your declarative profile.

In a Git repository, open **Workflows → Catalog → New workflow**. Name it `review-diff`, select **Repository** and set **Metadata** to `{"description":"Check a diff for bugs and missing tests."}`. Paste this into **Script**:

```js
phase('Review')
const notes = await parallel(['Bugs', 'Tests'].map(label =>
  () => agent(`Review the diff against ${args.base} for ${label}.`, { label })
))
if (notes.includes(null)) throw Error('Review incomplete')
phase('Summarize')
log('Both reviews returned notes.')
return agent(`Summarize these notes: ${JSON.stringify(notes)}`,
  { label: 'Editor' })
```

Set **Arguments** to `{"base":"main"}` (or your base branch). Choose **Save**, then **Run saved**.

Commit `.dsh/workflows/review-diff/{workflow.json,script.js}` to share the workflow. Repository scripts take precedence over names in `globalDir`, so check the scope before running unfamiliar code.

From chat, use `list_workflows`, `save_workflow` and `run_workflow` for saved scripts, `workflow` for inline JavaScript or `ralph` for a fresh agent each iteration.

## Persistent workflows

Saving a script preserves **the process**. A durable run also preserves **where you are in it**.

Durable plans checkpoint progress in SQLite, validate each stage independently and can pause for external events or human takeover. If a managed action’s outcome is unknown after a crash, the engine requires verification before retrying.

[Durable execution](engine/DURABLE.md) requires a trusted host integration and protected storage. Ordinary JavaScript runs like the example above have viewable history, but cannot resume mid-script.

## Development

Run `npm test` with the matching DSH and Cordis packages available to Node. The host supplies these dependencies.

[MIT license](LICENSE) · [Upstream engine license](engine/LICENSE) · [Fresh-agent loop license](ralph/LICENSE)
