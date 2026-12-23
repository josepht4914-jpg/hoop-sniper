export function FeedFailure({ label, retry }: { label: string; retry: () => void }) {
  return (
    <div className="dash-error" role="alert">
      <span>We couldn’t load {label}.</span>
      <button className="dash-refresh" type="button" onClick={retry}>
        Try again
      </button>
    </div>
  );
}
