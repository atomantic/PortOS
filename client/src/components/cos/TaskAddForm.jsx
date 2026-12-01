import { useEffect } from 'react';
import useTaskAddForm from './useTaskAddForm.js';
import TaskAddFormView from './TaskAddFormView.jsx';

export default function TaskAddForm(props) {
  const form = useTaskAddForm(props);
  const { descriptionRef } = form;
  const { focusRequest } = props;
  useEffect(() => {
    if (focusRequest) descriptionRef.current?.focus();
  }, [descriptionRef, focusRequest]);
  return <TaskAddFormView form={form} compact={props.compact} queueFirst={props.queueFirst} />;
}
