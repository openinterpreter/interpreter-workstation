import { useEffect, useRef, useState } from 'react';

export function useConversationSearch(isSidebar: boolean, searchOpen: boolean) {
  const [searchQuery, setSearchQuery] = useState('');
  const [keyboardSelectedIndex, setKeyboardSelectedIndex] = useState(-1);
  const sidebarResults = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isSidebar) return;
    if (!searchOpen) {
      setSearchQuery('');
      setKeyboardSelectedIndex(-1);
    }
  }, [searchOpen, isSidebar]);
  useEffect(() => {
    if (searchOpen && keyboardSelectedIndex >= 0) {
      sidebarResults.current?.children[keyboardSelectedIndex]?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [keyboardSelectedIndex, searchOpen]);

  return { searchQuery, setSearchQuery, keyboardSelectedIndex, setKeyboardSelectedIndex, sidebarResults };
}
