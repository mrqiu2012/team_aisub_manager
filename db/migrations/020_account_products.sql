INSERT INTO tool (provider_id, code, name)
SELECT id, 'antigravity', 'Antigravity' FROM provider WHERE code = 'google'
ON CONFLICT (provider_id, code) DO NOTHING;

UPDATE tool SET name = 'Grok Build'
WHERE code = 'cursor' AND provider_id = (SELECT id FROM provider WHERE code = 'cursor');
