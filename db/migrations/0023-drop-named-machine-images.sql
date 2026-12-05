DELETE FROM render_sandbox_bases WHERE json ? 'chosenImage';
UPDATE sandbox_resources SET json = json - 'image' WHERE json ? 'image';
