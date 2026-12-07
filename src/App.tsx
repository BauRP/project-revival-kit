import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/contexts/ThemeContext";
import { LanguageProvider } from "@/contexts/LanguageContext";
import { IdentityProvider } from "@/contexts/IdentityContext";
import Index from "./pages/Index.tsx";
import BackupRecoveryGate from "@/components/BackupRecoveryGate";

const queryClient = new QueryClient();

const App = () => {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <LanguageProvider>
          <BackupRecoveryGate>
          <IdentityProvider>
            <TooltipProvider>
              <Toaster />
              <Sonner />
              <Index />
            </TooltipProvider>
          </IdentityProvider>
          </BackupRecoveryGate>
        </LanguageProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
};

export default App;
