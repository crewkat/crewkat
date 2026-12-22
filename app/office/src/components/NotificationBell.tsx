import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api";
import { formatDateTime } from "../utils";

/** Notification centre (feature 14): bell + panel, unread count, mark-read. */
export function NotificationBell() {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const q = useQuery({ queryKey: ["notifications"], queryFn: () => api.listNotifications({}), retry: false, staleTime: 30_000 });
  const mark = useMutation({
    mutationFn: (ids: number[]) => api.markNotificationsRead({ ids }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["notifications"] }),
  });
  const unread = q.data?.unreadCount ?? 0;
  const rows = q.data?.notifications ?? [];
  return (
    <div className="notif-wrap">
      <button type="button" className="icon-btn" aria-label="Notifications" onClick={() => setOpen((v) => !v)}>🔔{unread > 0 ? <span className="nav-badge">{unread}</span> : null}</button>
      {open ? (
        <div className="panel notif-panel">
          <div className="panel-head"><h2>Notifications</h2>{unread > 0 ? <button type="button" className="link-btn" onClick={() => mark.mutate([])}>Mark all read</button> : null}</div>
          {q.isLoading ? <div className="empty-state small"><p>Loading…</p></div> : null}
          {!q.isLoading && rows.length === 0 ? <div className="empty-state small"><p>No notifications yet.</p></div> : null}
          <ul className="feed-list">
            {rows.map((n) => (
              <li key={n.id} className="feed-item">
                <div className="feed-main">
                  <span className="feed-title" style={n.isRead ? { fontWeight: 500 } : undefined}>{n.titleEn}</span>
                  <span className="feed-meta">{formatDateTime(n.createdAt)}</span>
                </div>
                {!n.isRead ? <button type="button" className="link-btn" onClick={() => mark.mutate([n.id])}>Mark read</button> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
