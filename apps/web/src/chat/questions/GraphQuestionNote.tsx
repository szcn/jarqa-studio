import type { AgentQuestion } from '@studio/contracts';
import { useTaskGraph } from '../../api/graphs';
import { t } from '../../i18n';

/**
 * #439: which graph task asks, by its title. The question carries only `graphTaskId`; the title
 * comes from the graph (`GET /api/graphs/:id`, the same read the multi-agent panel makes). While
 * the graph is not read, or the task is not in it, the task's id is shown, labelled as an id.
 */
export function GraphQuestionNote({ question }: { question: AgentQuestion }) {
  const graph = useTaskGraph(question.graphId ?? null);
  const taskId = question.graphTaskId ?? '';
  const title = graph.data?.tasks.find((task) => task.id === taskId)?.title;
  return (
    <p
      className="text-xs text-fg-secondary"
      data-testid="question-graph-note"
      data-task-id={taskId}
    >
      {title === undefined
        ? t('questions.graph.note', { task: taskId })
        : t('questions.graph.noteTitled', { title })}
    </p>
  );
}
