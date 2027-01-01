# DSH Better Workflows

**The quality of a review depends on the model. Whether the review runs at all should not.**

`dsh-workflows` is a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that lets you define a multi-agent process in JavaScript, save it alongside your code and run it by name.

## Why workflows?

Suppose every change needs two independent reviews, one for bugs and one for missing tests. A third agent should summarize the findings only after both reviewers report back.

OpenSpec can capture the requirements and put those reviews on a checklist. It doesn't create the running process, dispatch the reviewers or block the summary when a report is missing. And if you leave it to the model to decide when to invoke a built-in workflow, the same request can trigger different steps on different runs. That's fine for exploratory work. It's a poor fit for a required check.

With an explicit workflow, **you decide what runs, in what order and what happens on failure**. In the [example below](#try-a-two-stage-review), the script starts both reviewers in parallel and stops if either returns `null`. The model can still miss a bug, but it doesn't get to waive the second review. To make the process mandatory, have your entry point launch the saved workflow directly rather than relying on a chat prompt to select it.

## Inside a DSH session

The run appears in the conversation, right under the request. Expand the completed turn and **Analysis completed** to see the workflow card. Open a stage to see its agents, expand **Log** for progress messages, or choose **Inspect** for the sidebar view.

![DSH chat showing a shopping cart review request, both review agents, the summary stage and the empty-cart finding](docs/session.png)

[Read the session log excerpt](docs/session.jsonl). This isolated DSH Web demo replays events from the example workflow with scripted agent replies. The excerpt covers one turn, from the request through the result, without the session header or profile settings.

## Why a separate plugin?

DeepSeek Harness [removed the built-in `workflow` and `ralph` tools, their execution engine and the workflow run card](https://github.com/deepseek-ai/deepseek-harness/blob/cfe24186a1f67b8445b3306e5a5fdb8e04011f5e/docs/upgrade-guide/v0.3.0-rc.3/workflow-ralph-removal/guide.md). Subagents still work well for one-off tasks. We wanted to keep running our existing scripts without asking an agent to reconstruct the same sequence of steps every time.

This fork adapts the upstream engine and run UI, restores fresh-agent loops, and adds three things we needed for everyday use:

- **A saved workflow catalog.** Version a script alongside the code it reviews, or share it across repositories. Change the arguments between runs without editing the script.
- **A session run inspector.** Reopen a run, see which stage took time, follow a link to a child session, and read the log and result without rerunning anything.
- **Persistent runs (opt-in).** A durable plan records execution state in SQLite. After a restart, you can recover the same run instead of asking a model to reconstruct progress from chat.

<img src="docs/run.png" width="564" alt="Run inspector showing two parallel reviewers, a summary agent, the log and the final finding">

## Try a two-stage review

The bundle targets **DSH 0.4.0-rc.2** and **Node.js ^22.19.0 or >=24.0.0**. In a user-managed DSH profile, choose **Plugins → Add plugin** and select the cloned repository directory. For declarative profiles, include the `dsh-workflows` bundle using your profile manager instead.

1. Open a session in a Git repository. In the right sidebar, choose **Workflows → Catalog → New workflow**.
2. Name it `review-diff`, select **Repository**, and enter `{"description":"Check a diff for bugs and missing tests."}` under **Metadata**.
3. Paste this function body into **Script**:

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

4. Set **Arguments** to `{"base":"main"}` (or your base branch). Choose **Save**, then **Run saved**. Open **Runs** or click **Inspect** on the chat card to follow the review.

`parallel()` waits for both reviewers. A failed agent can return `null`, so the script stops rather than presenting a partial review as complete. For independent items that can move to the next stage as soon as each is ready, use `pipeline()` instead.

<details>
<summary>See the saved example in the catalog</summary>

<img src="docs/catalog.png" width="564" alt="Catalog editor with the review-diff script, repository scope, main branch argument and Run saved button">

</details>

*The catalog and inspector screenshots show the same example with scripted agent replies. The timings are not model benchmarks.*

## Reuse a workflow

Repository workflows live in `.dsh/workflows/<name>/` as `workflow.json` and `script.js`. Commit both to share the workflow with teammates. For personal workflows, set the plugin's `globalDir` to a directory you control. A repository workflow with the same name takes precedence, so check the scope and read unfamiliar scripts before running them.

From chat, ask DSH to “Run `review-diff` with `base` set to `main`.” The agent can use `list_workflows`, `save_workflow` and `run_workflow`, or run an inline script with `workflow`. Use `ralph` when each iteration should start with a fresh agent rather than continuing the same conversation.

## Persistent workflows

Saving a script preserves **the process**. A durable run also preserves **where you are in it**. For example, if the host stops after a stage passes validation, you can resume from the checkpoint without asking another agent to redo that stage.

- Each stage has fixed acceptance criteria. An independent checker evaluates the output before the next stage can use it.
- A run can wait for an external event. An operator can also take over a stage and hand it back to automation.
- For managed external actions, the engine records reservations and receipts. If a submission's outcome is unknown after a crash, recovery requires verification rather than a blind retry.

Durability requires a trusted host integration and protected storage. It does **not** checkpoint arbitrary JavaScript like the review example above. The standard inspector can reopen that run's history, but it can't restart the script halfway through. See the [durable workflow guide](engine/DURABLE.md) for setup, supported plans and recovery rules.

## Development

Run `npm test` with the matching DSH runtime packages available to Node. The tests use DSH and Cordis modules supplied by the host; installing this repository alone does not provide them.

[MIT license](LICENSE) · [Upstream engine license](engine/LICENSE) · [Fresh-agent loop license](ralph/LICENSE)
