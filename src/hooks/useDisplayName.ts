import { useEffect, useState } from 'react';
import { getUserName } from '../api';

export function useDisplayName() {
  const [name, setName] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function loadName() {
      let nextUserName: string | null = null;
      try {
        const { userName } = await getUserName();
        nextUserName = userName;
      } catch (error) {
        console.error('Error loading user name:', error);
      }
      setName(nextUserName);
      setEditValue(nextUserName || '');
      setLoading(false);
    }
    loadName();
  }, []);

  return { name, setName, editValue, setEditValue, loading };
}
