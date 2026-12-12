"use client";

export default function PageError({ error, reset }: { error: Error; reset: () => void }) {
  return (
    <div className="failure" role="alert">
      <h1 className="failure-title">This page stopped working</h1>
      <p>{error.message}</p>
      <p>
        <button type="button" className="button-quiet" onClick={reset}>
          Load it again
        </button>
      </p>
    </div>
  );
}
