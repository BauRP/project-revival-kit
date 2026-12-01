import { useCallback, useEffect, useRef, useState } from "react";
import { readFolderCatalog, subscribeFolderCatalog, addLocalFolder, renameLocalFolder, removeLocalFolder, type ChatFolder } from "@/lib/folder-catalog";
export type { ChatFolder };
/** Both folder screens observe the same durable catalog, not separate localStorage snapshots. */
export const useFolders = () => {
  const [folders, setFolders] = useState<ChatFolder[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const scope = useRef({ active: false, revision: 0 });
  const load = useCallback(async () => {
    if (!scope.current.active) return;
    const token = ++scope.current.revision;
    try {
      const rows = await readFolderCatalog();
      if (!scope.current.active || token !== scope.current.revision) return;
      setFolders(rows);
      setActiveId(prev => rows.some(row => row.id === prev) ? prev : rows[0]?.id ?? null);
      setError(false);
    } catch {
      if (!scope.current.active || token !== scope.current.revision) return;
      setFolders([]); setActiveId(null); setError(true);
    } finally {
      if (scope.current.active && token === scope.current.revision) setLoading(false);
    }
  }, []);
  useEffect(() => {
    scope.current.active = true;
    const unsubscribe = subscribeFolderCatalog(() => { void load(); });
    void load();
    return () => { scope.current.active = false; scope.current.revision++; unsubscribe(); };
  }, [load]);
  return {
    folders, activeId, setActiveId, loading, error, hasSession: false,
    addFolder: addLocalFolder, renameFolder: renameLocalFolder, removeFolder: removeLocalFolder, reload: load,
  };
};
