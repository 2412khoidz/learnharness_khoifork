import type { PluginFrontendContext, PluginProblemRenderer, PluginQuestionRenderer } from "learnharness-plugin-api";
import { PROBLEM_TYPE_ID, QUESTION_TYPE_ID, type ListeningAnswer, type ListeningCueItem, type ListeningPayload } from "./contract.ts";
import { mountListeningPanel } from "./panel.ts";
import {
  formatListeningBadge,
  mountListeningAnsweredView,
  mountListeningProblemEditor,
  mountListeningQuestionEditor,
} from "./question-ui.ts";

const sessions = ["teaching", "practice"] as const;
const headphonesIcon =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3"/></svg>';

export function activate(ctx: PluginFrontendContext): () => void {
  const loadCues = async (args: { audioPath: string; startSec: number; endSec: number }): Promise<ListeningCueItem[]> => {
    const res = await ctx.call("get-cues", args);
    return Array.isArray(res) ? (res as ListeningCueItem[]) : [];
  };

  const unregisterQuestion = ctx.registerQuestionRenderer({
    id: QUESTION_TYPE_ID,
    supportedContractVersions: [1],
    mountAnswerEditor: mountListeningQuestionEditor,
    formatGradingBadge: formatListeningBadge,
    mountAnswered(container, props) {
      return mountListeningAnsweredView(container, ctx.ui, {
        questionMarkdown: props.input.question,
        payload: props.input.payload,
        answer: props.answer,
        outcome: props.grading,
        loadCues,
        signal: props.signal,
      });
    },
  } as PluginQuestionRenderer<ListeningPayload, ListeningAnswer> as unknown as PluginQuestionRenderer);

  const unregisterProblem = ctx.registerProblemRenderer({
    id: PROBLEM_TYPE_ID,
    supportedContractVersions: [1],
    mountSubmissionEditor: mountListeningProblemEditor,
    formatProcessingBadge: formatListeningBadge,
    mountSubmitted(container, props) {
      return mountListeningAnsweredView(container, ctx.ui, {
        payload: props.input.payload,
        answer: props.submission,
        outcome: props.processing,
        loadCues,
        signal: props.signal,
      });
    },
  } as PluginProblemRenderer<ListeningPayload, ListeningAnswer> as unknown as PluginProblemRenderer);

  const panel = ctx.registerSidePanel({
    id: "listening-library",
    title: "Listening",
    mount(container, context) {
      if (context.surface !== "session") return;
      return mountListeningPanel(container, ctx, context.signal);
    },
  });

  const unregisterAction = ctx.registerAction({
    id: "open-listening",
    name: "Listening",
    icon: headphonesIcon,
    run(context) {
      if (context.surface !== "session") return;
      panel.open(context.surfaceTarget);
    },
  });

  const unregisterPlace = ctx.placeAction({
    id: "open-listening",
    actionId: "open-listening",
    location: "top-bar",
    sessions: [...sessions],
    iconOnly: true,
  });

  return () => {
    try { unregisterPlace(); }
    finally {
      try { unregisterAction(); }
      finally {
        try { panel.dispose(); }
        finally {
          try { unregisterProblem(); }
          finally { unregisterQuestion(); }
        }
      }
    }
  };
}
