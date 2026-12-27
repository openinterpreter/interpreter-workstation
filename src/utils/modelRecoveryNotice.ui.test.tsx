import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { AppToast } from "../components/ui/AppToast";
import { modelRecoveryNotice } from "./modelRecoveryNotice";

test.each([true, false])("displays complete, private recovery guidance (saved: %s)", (persisted) => {
  const event = { persisted, backupSaved: true, backupPath: "/synthetic/private", issues: ["private profile"] };
  render(<AppToast message={modelRecoveryNotice(event)} variant="error" onDismiss={vi.fn()} />);
  const notice = screen.getByText(/dated copy beside config\.toml private\.$/);
  expect(notice).toHaveTextContent(persisted ? /settings repaired/ : /Check access and free space, then retry/);
  expect(notice).not.toHaveTextContent(/synthetic|private profile/);
  expect(modelRecoveryNotice({ persisted, backupSaved: false })).not.toContain("copy");
});
