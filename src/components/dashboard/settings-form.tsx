import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch, errorMessage } from "@/lib/api-client";
import type { GlobalSettings } from "@/lib/settings";

export function SettingsForm() {
  const [checkInterval, setCheckInterval] = useState(5);
  const [busy, setBusy] = useState<"loading" | "saving" | null>("loading");

  useEffect(() => {
    apiFetch<GlobalSettings>("/api/settings")
      .then((settings) => setCheckInterval(settings.defaultMonitoringInterval))
      .catch((error) => toast.error(errorMessage(error)))
      .finally(() => setBusy(null));
  }, []);

  const handleSave = async () => {
    setBusy("saving");
    try {
      await apiFetch("/api/settings", {
        json: { defaultMonitoringInterval: checkInterval },
        method: "POST",
      });
      toast.success("Settings saved");
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="checkInterval">Check interval (minutes)</Label>
        <Input
          disabled={busy === "loading"}
          id="checkInterval"
          min={5}
          onChange={(e) => setCheckInterval(e.target.valueAsNumber)}
          type="number"
          value={Number.isNaN(checkInterval) ? "" : checkInterval}
        />
        <p className="text-muted-foreground text-xs">
          How often every service is checked. Minimum 5 minutes, since the
          schedule runs every 5. On the free plan one run handles about 40
          services.
        </p>
      </div>

      <Button disabled={busy !== null} onClick={handleSave}>
        {busy === "saving" ? "saving…" : "save monitoring"}
      </Button>
    </div>
  );
}
