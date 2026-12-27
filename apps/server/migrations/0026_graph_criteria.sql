-- K-348: the acceptance criteria a task graph was submitted with (full text, their
-- own field, outside the 2000-character goal) and the ones the manager declared untestable, as
-- JSON. NULL on older rows and on graphs without criteria. Only adds a column.
ALTER TABLE task_graphs ADD COLUMN criteria_json TEXT;
