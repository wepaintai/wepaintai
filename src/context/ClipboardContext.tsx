import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, ReactNode } from 'react';

type ClipboardContextValue = {
  isMouseOverCanvasRef: React.MutableRefObject<boolean>;
  setIsMouseOverCanvas: (value: boolean) => void;
  isMouseOverToolboxRef: React.MutableRefObject<boolean>;
  setIsMouseOverToolbox: (value: boolean) => void;
  isAIModalOpenRef: React.MutableRefObject<boolean>;
  isAnyModalOpenRef: React.MutableRefObject<boolean>;
  setModalOpen: (value: boolean) => void;
};

const ClipboardContext = createContext<ClipboardContextValue | null>(null);

export function useClipboardContext(): ClipboardContextValue {
  const ctx = useContext(ClipboardContext);
  if (!ctx) {
    throw new Error('useClipboardContext must be used within a ClipboardProvider');
  }
  return ctx;
}

export function ClipboardProvider({
  children,
  isAIModalOpen,
  isAnyModalOpen,
}: {
  children: ReactNode;
  isAIModalOpen: boolean;
  isAnyModalOpen?: boolean;
}) {
  // Store hover/modal flags in refs so mouseenter/mouseleave transitions
  // never trigger React re-renders of the entire canvas or toolbox trees.
  const isMouseOverCanvasRef = useRef(false);
  const isMouseOverToolboxRef = useRef(false);
  const isAIModalOpenRef = useRef(isAIModalOpen);
  const isAnyModalOpenRef = useRef(isAnyModalOpen ?? isAIModalOpen);

  useEffect(() => {
    isAIModalOpenRef.current = isAIModalOpen;
    if (isAnyModalOpen === undefined) {
      isAnyModalOpenRef.current = isAIModalOpen;
    }
  }, [isAIModalOpen, isAnyModalOpen]);

  useEffect(() => {
    if (isAnyModalOpen !== undefined) {
      isAnyModalOpenRef.current = isAnyModalOpen;
    }
  }, [isAnyModalOpen]);

  const setIsMouseOverCanvas = useCallback((value: boolean) => {
    isMouseOverCanvasRef.current = value;
  }, []);

  const setIsMouseOverToolbox = useCallback((value: boolean) => {
    isMouseOverToolboxRef.current = value;
  }, []);

  const setModalOpen = useCallback((value: boolean) => {
    isAnyModalOpenRef.current = value;
  }, []);

  const value = useMemo<ClipboardContextValue>(
    () => ({
      isMouseOverCanvasRef,
      setIsMouseOverCanvas,
      isMouseOverToolboxRef,
      setIsMouseOverToolbox,
      isAIModalOpenRef,
      isAnyModalOpenRef,
      setModalOpen,
    }),
    [setIsMouseOverCanvas, setIsMouseOverToolbox, setModalOpen],
  );

  return (
    <ClipboardContext.Provider value={value}>
      {children}
    </ClipboardContext.Provider>
  );
}

export { ClipboardContext };
