// Required fields (workspace setting). Pure.
const LABEL = { project: 'project', description: 'description', tags: 'tags', task: 'task' };

/** fields: {description, project_id, task_id, tag_ids}. Returns the names of missing required fields. */
export function missingRequired(required, fields) {
  const miss = [];
  for (const r of required || []) {
    if (r === 'project' && !fields.project_id) miss.push('project');
    else if (r === 'description' && !String(fields.description || '').trim()) miss.push('description');
    else if (r === 'tags' && !(fields.tag_ids && fields.tag_ids.length)) miss.push('tags');
    else if (r === 'task' && !fields.task_id) miss.push('task');
  }
  return miss;
}
export function requiredMessage(missing) {
  return missing.length ? `Fill out the required fields: ${missing.map((m) => LABEL[m] || m).join(', ')}` : null;
}
